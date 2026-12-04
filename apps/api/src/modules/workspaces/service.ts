import {
  canChangeRole,
  canRemoveMember,
  hasPermission,
  type CreateWorkspaceRequest,
  type DeleteWorkspaceRequest,
  type Member,
  type MemberListResponse,
  type Role,
  type TransferOwnershipRequest,
  type UpdateWorkspaceRequest,
  type Workspace,
  type WorkspaceSummary,
  type WorkspaceWithRole,
} from '@resolve/shared';
import type { Kysely, Transaction } from 'kysely';
import { AppError } from '../../http/errors.js';
import { ulid } from '../../infra/ids.js';
import type { SystemEvent, SystemEventBus } from '../../infra/mongo/system-events.js';
import type { Database } from '../../infra/mysql/db.js';
import { isDuplicateKey, withTransaction } from '../../infra/mysql/transactions.js';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import type { ApiKeysService } from '../api-keys/service.js';
import { actorOf, type AuditService } from '../audit/service.js';
import type { CredentialsService } from '../auth/credentials.js';
import { IdentityCache } from '../auth/identity-cache.js';
import type { RequestMeta, TenantContext, UserContext } from '../context.js';
import {
  workspacesRepository as repo,
  type MemberRow,
  type MembershipRow,
  type WorkspaceRow,
} from './repository.js';
import { workspacesSystemRepository } from './system-repository.js';

export function toWorkspace(r: WorkspaceRow): Workspace {
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    plan: r.plan,
    createdAt: r.created_at.toISOString(),
  };
}

export function toMember(r: MemberRow): Member {
  return {
    userId: r.user_id,
    email: r.email,
    displayName: r.display_name,
    role: r.role,
    emailVerified: r.email_verified_at !== null,
    joinedAt: r.created_at.toISOString(),
  };
}

/** ASCII slug from a display name; empty input falls back to "workspace". */
export function slugify(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base.length >= 3 ? base : `workspace${base ? `-${base}` : ''}`;
}

/**
 * Workspaces one user may own (review L4). Three on the free tier (release fixes P1-3): with the
 * aggregate owner storage cap (STORAGE_QUOTA_OWNER_MB) more workspaces would not add capacity,
 * and fewer workspaces per account also bounds per-workspace fair shares (widget streams, AI and
 * embedding slices) that one account could otherwise multiply.
 */
export const MAX_OWNED_WORKSPACES = 3;

const slugTaken = () =>
  AppError.withReason(409, 'CONFLICT', 'SLUG_TAKEN', 'That workspace URL is already taken');
const roleNotAllowed = (message = 'You cannot change that member’s role') =>
  AppError.withReason(403, 'FORBIDDEN', 'ROLE_NOT_ALLOWED', message);
const lastOwner = () =>
  AppError.withReason(409, 'CONFLICT', 'LAST_OWNER', 'A workspace must keep at least one owner');
const wrongPassword = () =>
  AppError.withReason(403, 'FORBIDDEN', 'INVALID_CREDENTIALS', 'Password is incorrect');

function requireUser(ctx: TenantContext): { userId: string; role: Role } {
  if (ctx.principal.kind !== 'user' || !ctx.role) {
    throw AppError.forbidden('This action requires a signed-in member');
  }
  return { userId: ctx.principal.userId, role: ctx.role };
}

const ownerCount = (rows: readonly MembershipRow[]) =>
  rows.filter((r) => r.role === 'owner').length;

export class WorkspacesService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly credentials: CredentialsService,
    private readonly audit: AuditService,
    private readonly cache: IdentityCache,
    private readonly events: SystemEventBus,
    private readonly apiKeys: ApiKeysService,
  ) {}

  private admissionCheck: () => void = () => undefined;

  /**
   * Platform admission control (release security RS-H2): called before every new workspace
   * (sign-up, create, demo); it throws while platform storage is restricted.
   */
  setAdmissionCheck(check: () => void): void {
    this.admissionCheck = check;
  }

  /**
   * Account deletion, workspace side (release security RS-M3), inside the caller's transaction:
   * a workspace where the user is the only member is soft-deleted (purged after the grace
   * period); elsewhere the membership is removed. A sole owner of a workspace with other members
   * must transfer ownership first (409 LAST_OWNER; the transaction rolls back).
   */
  async prepareAccountDeletion(
    trx: Kysely<Database>,
    userId: string,
    meta: RequestMeta,
    now = new Date(),
  ): Promise<{ deletedWorkspaces: string[]; leftWorkspaces: string[] }> {
    const deletedWorkspaces: string[] = [];
    const leftWorkspaces: string[] = [];
    for (const w of await workspacesSystemRepository.listWorkspacesOfUser(this.db, userId)) {
      const ws = toWorkspaceId(w.id);
      await runInTenant({ workspaceId: ws, userId }, async () => {
        const rows = await repo.lockMemberships(trx, ws);
        const mine = rows.find((r) => r.user_id === userId);
        if (!mine) return;
        if (rows.length === 1) {
          await repo.updateWorkspace(trx, ws, { deleted_at: now, updated_at: now });
          await repo.revokePendingInvites(trx, ws, now);
          await this.apiKeys.revokeAllForWorkspace(trx, ws, now);
          await this.audit.record(
            {
              action: 'workspace.deleted',
              workspaceId: ws,
              actor: { type: 'user', id: userId },
              target: { type: 'workspace', id: ws },
              meta: { slug: w.slug, name: w.name, reason: 'account_deleted' },
              request: meta,
            },
            trx,
          );
          deletedWorkspaces.push(ws);
          return;
        }
        if (mine.role === 'owner' && ownerCount(rows) === 1) {
          throw AppError.withReason(
            409,
            'CONFLICT',
            'LAST_OWNER',
            `You are the only owner of "${w.name}": transfer ownership or delete it first`,
          );
        }
        await repo.deleteMembership(trx, ws, userId);
        await this.audit.record(
          {
            action: 'member.left',
            workspaceId: ws,
            actor: { type: 'user', id: userId },
            target: { type: 'user', id: userId },
            meta: { reason: 'account_deleted' },
            request: meta,
          },
          trx,
        );
        leftWorkspaces.push(ws);
      });
    }
    return { deletedWorkspaces, leftWorkspaces };
  }

  /** Plan and owner verification, for storage tiers (RS-H2). Undefined for deleted workspaces. */
  async storageProfile(
    workspaceId: string,
  ): Promise<{ plan: string; verifiedOwner: boolean; ownerUserId: string | null } | undefined> {
    const ws = toWorkspaceId(workspaceId);
    return runInTenant({ workspaceId: ws }, async () => {
      const row = await repo.findWorkspace(this.db, ws);
      if (!row) return undefined;
      const profile = await repo.outboundProfile(this.db, ws);
      return {
        plan: row.plan,
        verifiedOwner: profile?.verifiedOwner === true,
        // The account charged for the workspace's storage (aggregate owner quota, P1-3).
        ownerUserId: profile?.ownerUserId ?? null,
      };
    });
  }

  /** Late-bound: modules that keep per-member data in a workspace (notification feeds). */
  private readonly memberRemovedHooks: ((workspaceId: string, userId: string) => Promise<void>)[] =
    [];

  /**
   * Called after a member left or was removed (the membership is gone and the change is
   * published). Hooks handle and log their own failures; the removal itself already stands.
   */
  onMemberRemoved(hook: (workspaceId: string, userId: string) => Promise<void>): void {
    this.memberRemovedHooks.push(hook);
  }

  private async memberRemoved(workspaceId: string, userId: string): Promise<void> {
    for (const hook of this.memberRemovedHooks) await hook(workspaceId, userId);
  }

  // ---------------------------------------------------------------- tenancy lookups

  /**
   * Members who can be notified, in join order, with their roles and names (notification fan-out;
   * tenant scope; MySQL is the source of truth for membership). Disabled accounts are left out:
   * they cannot sign in. Unverified ones stay: they sign in and work tickets (only emailing
   * customers needs a verified address), so a new owner hears about their first ticket.
   */
  async recipients(
    workspaceId: string,
  ): Promise<{ userId: string; role: Role; displayName: string }[]> {
    const rows = await repo.listMembers(this.db, workspaceId, undefined, { activeOnly: true });
    return rows.map((r) => ({ userId: r.user_id, role: r.role, displayName: r.display_name }));
  }

  /** Role of a user in a live workspace (cached 30 s); undefined for non-members. Tenant scope. */
  async membershipRole(workspaceId: string, userId: string): Promise<Role | undefined> {
    const key = IdentityCache.membershipKey(workspaceId, userId);
    const cached = this.cache.memberships.get(key);
    if (cached) return cached.role;
    const epoch = this.cache.epoch;
    const row = await repo.findActiveMembership(this.db, workspaceId, userId);
    if (row && this.cache.epoch === epoch) this.cache.memberships.set(key, { role: row.role });
    return row?.role;
  }

  /** Name and owner addresses of a live workspace (security notices), read in its tenant scope. */
  async ownerContacts(
    workspaceId: string,
  ): Promise<{ name: string; emails: string[] } | undefined> {
    const ws = toWorkspaceId(workspaceId);
    return runInTenant({ workspaceId: ws }, async () => {
      const row = await repo.findWorkspace(this.db, ws);
      if (!row) return undefined;
      const members = await repo.listMembers(this.db, ws);
      return {
        name: row.name,
        emails: members.filter((m) => m.role === 'owner').map((m) => m.email),
      };
    });
  }

  /** Creation time and verified-owner flag for outbound mail rules (tenant scope). */
  outboundProfile(workspaceId: string): Promise<
    | {
        createdAt: Date;
        verifiedOwner: boolean;
        ownerUserId: string | null;
        ownerCreatedAt: Date | null;
        ownerEmail: string | null;
      }
    | undefined
  > {
    return repo.outboundProfile(this.db, workspaceId);
  }

  apiKeyCreator(workspaceId: string, keyId: string): Promise<string | null> {
    return repo.apiKeyCreator(this.db, workspaceId, keyId);
  }

  workspaceIsLive(workspaceId: string): Promise<boolean> {
    return repo.workspaceIsLive(this.db, workspaceId);
  }

  // ---------------------------------------------------------------- workspaces

  /**
   * Creates a workspace with `ownerId` as Owner inside `trx`. Runs in the new workspace's
   * tenant scope, so the tenant guard checks every insert.
   */
  async provision(
    trx: Transaction<Database>,
    ownerId: string,
    name: string,
    meta: RequestMeta,
    requestedSlug?: string,
  ): Promise<string> {
    this.admissionCheck();
    const id = toWorkspaceId(ulid());
    return runInTenant({ workspaceId: id, userId: ownerId }, async () => {
      const now = new Date();
      const base = requestedSlug ?? slugify(name);
      for (let attempt = 0; ; attempt++) {
        // Retries append 5 random base32 characters (ULID randomness, already lower-case safe).
        const slug =
          attempt === 0 ? base : `${base.slice(0, 40)}-${ulid().slice(-5).toLowerCase()}`;
        try {
          await repo.insertWorkspace(trx, { id, name, slug, created_at: now, updated_at: now });
          break;
        } catch (err) {
          if (!isDuplicateKey(err, 'uq_workspaces_slug')) throw err;
          if (requestedSlug !== undefined || attempt >= 5) throw slugTaken();
        }
      }
      await repo.insertMembership(trx, {
        workspace_id: id,
        user_id: ownerId,
        role: 'owner',
        created_at: now,
        updated_at: now,
      });
      await this.audit.record(
        {
          action: 'workspace.created',
          workspaceId: id,
          actor: { type: 'user', id: ownerId },
          target: { type: 'workspace', id },
          meta: { name },
          request: meta,
        },
        trx,
      );
      return id;
    });
  }

  /** The user's live workspaces. Cross-tenant by nature: explicit system scope. */
  async listForUser(userId: string): Promise<WorkspaceWithRole[]> {
    const rows = await workspacesSystemRepository.listWorkspacesOfUser(this.db, userId);
    return rows.map((r) => ({ workspace: toWorkspace(r), role: r.role }));
  }

  async summariesForUser(userId: string): Promise<WorkspaceSummary[]> {
    return (await this.listForUser(userId)).map((w) => ({
      id: w.workspace.id,
      name: w.workspace.name,
      slug: w.workspace.slug,
      role: w.role,
    }));
  }

  async create(ctx: UserContext, input: CreateWorkspaceRequest): Promise<WorkspaceWithRole> {
    // Beyond the sign-up workspace: verified email required, and a cap per owner (review L4).
    // The cap is soft under concurrency (read outside a lock; RL6 accepted): at worst a few
    // simultaneous requests can exceed it by the number of requests in flight. Soft-deleted
    // workspaces count until purge (their data is kept and charged, review M3).
    const owned = await workspacesSystemRepository.countOwnedWorkspaces(this.db, ctx.userId);
    if (owned >= 1 && !ctx.emailVerified) {
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'EMAIL_NOT_VERIFIED',
        'Verify your email address before creating more workspaces',
      );
    }
    if (owned >= MAX_OWNED_WORKSPACES) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'WORKSPACE_LIMIT_REACHED',
        `You can own at most ${String(MAX_OWNED_WORKSPACES)} workspaces`,
      );
    }
    const id = await withTransaction(this.db, (trx) =>
      this.provision(trx, ctx.userId, input.name, ctx.meta, input.slug),
    );
    const ws = toWorkspaceId(id);
    const row = await runInTenant({ workspaceId: ws }, () => repo.findWorkspace(this.db, ws));
    if (!row) throw new Error('workspace vanished after insert');
    return { workspace: toWorkspace(row), role: 'owner' };
  }

  async get(ctx: TenantContext): Promise<Workspace> {
    const row = await repo.findWorkspace(this.db, ctx.workspaceId);
    if (!row) throw AppError.notFound();
    return toWorkspace(row);
  }

  async getWithRole(ctx: TenantContext): Promise<WorkspaceWithRole> {
    const { role } = requireUser(ctx);
    return { workspace: await this.get(ctx), role };
  }

  async update(ctx: TenantContext, input: UpdateWorkspaceRequest): Promise<Workspace> {
    const before = await this.get(ctx);
    const now = new Date();
    try {
      await withTransaction(this.db, async (trx) => {
        await repo.updateWorkspace(trx, ctx.workspaceId, {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          updated_at: now,
        });
        await this.audit.record(
          {
            action: 'workspace.updated',
            workspaceId: ctx.workspaceId,
            actor: actorOf(ctx.principal),
            target: { type: 'workspace', id: ctx.workspaceId },
            meta: {
              ...(input.name !== undefined ? { name: { from: before.name, to: input.name } } : {}),
              ...(input.slug !== undefined ? { slug: { from: before.slug, to: input.slug } } : {}),
            },
            request: ctx.meta,
          },
          trx,
        );
      });
    } catch (err) {
      if (isDuplicateKey(err, 'uq_workspaces_slug')) throw slugTaken();
      throw err;
    }
    return this.get(ctx);
  }

  /** Soft delete (Owner): typed slug + password; invites and API keys are revoked with it. */
  async delete(ctx: TenantContext, input: DeleteWorkspaceRequest): Promise<void> {
    const { userId } = requireUser(ctx);
    const ws = await this.get(ctx);
    if (input.confirmSlug.trim().toLowerCase() !== ws.slug) {
      throw AppError.withReason(
        400,
        'BAD_REQUEST',
        'CONFIRMATION_MISMATCH',
        'Type the workspace URL exactly to confirm',
      );
    }
    await this.reauthenticate(ctx, userId, input.password, 'workspace_delete');
    const now = new Date();
    await withTransaction(this.db, async (trx) => {
      const rows = await repo.lockMemberships(trx, ctx.workspaceId);
      if (rows.find((r) => r.user_id === userId)?.role !== 'owner') throw roleNotAllowed();
      await repo.updateWorkspace(trx, ctx.workspaceId, { deleted_at: now, updated_at: now });
      await repo.revokePendingInvites(trx, ctx.workspaceId, now);
      await this.apiKeys.revokeAllForWorkspace(trx, ctx.workspaceId, now);
      await this.audit.record(
        {
          action: 'workspace.deleted',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'workspace', id: ctx.workspaceId },
          meta: { slug: ws.slug, name: ws.name },
          request: ctx.meta,
        },
        trx,
      );
    });
    await this.events.publish({ type: 'workspace.deleted', workspaceId: ctx.workspaceId });
  }

  /** Password re-authentication for destructive actions; failures are audited (review L6). */
  private async reauthenticate(
    ctx: TenantContext,
    userId: string,
    password: string,
    during: 'workspace_delete' | 'ownership_transfer',
  ): Promise<void> {
    if (await this.credentials.verifyPassword(userId, password)) return;
    await this.audit.record({
      action: 'auth.login_failed',
      workspaceId: ctx.workspaceId,
      actor: { type: 'user', id: userId },
      target: { type: 'workspace', id: ctx.workspaceId },
      meta: { during },
      request: ctx.meta,
    });
    throw wrongPassword();
  }

  // ---------------------------------------------------------------- members

  async listMembers(ctx: TenantContext): Promise<MemberListResponse> {
    const rows = await repo.listMembers(this.db, ctx.workspaceId);
    return { members: rows.map(toMember) };
  }

  private async member(ctx: TenantContext, userId: string): Promise<Member> {
    const [row] = await repo.listMembers(this.db, ctx.workspaceId, userId);
    if (!row) throw AppError.notFound('Member not found');
    return toMember(row);
  }

  private async publishMembership(workspaceId: string, userIds: string[]): Promise<void> {
    for (const userId of userIds) {
      const event: SystemEvent = { type: 'membership.changed', workspaceId, userId };
      await this.events.publish(event);
    }
  }

  /**
   * Role change under a lock on every membership row of the workspace: concurrent changes
   * serialise, so two owners demoting each other cannot leave the workspace ownerless, and the
   * actor's own role is re-read inside the transaction.
   */
  async changeRole(ctx: TenantContext, targetUserId: string, newRole: Role): Promise<Member> {
    const { userId } = requireUser(ctx);
    if (targetUserId === userId) throw roleNotAllowed('You cannot change your own role');
    let revokedKeys: string[] = [];
    const changed = await withTransaction(this.db, async (trx) => {
      const rows = await repo.lockMemberships(trx, ctx.workspaceId);
      const actor = rows.find((r) => r.user_id === userId);
      const target = rows.find((r) => r.user_id === targetUserId);
      if (!actor) throw AppError.notFound();
      if (!target) throw AppError.notFound('Member not found');
      if (!canChangeRole(actor.role, target.role, newRole)) throw roleNotAllowed();
      if (target.role === newRole) return false;
      if (target.role === 'owner' && ownerCount(rows) <= 1) throw lastOwner();
      await repo.updateRole(trx, ctx.workspaceId, targetUserId, newRole, new Date());
      // Keys outlive sessions: a member who can no longer manage keys loses the ones they
      // minted here (ADR-0017, review M2).
      if (!hasPermission(newRole, 'apiKeys.manage')) {
        revokedKeys = await this.apiKeys.revokeKeysOfMember(
          trx,
          ctx.workspaceId,
          targetUserId,
          'member_demoted',
          ctx.meta,
        );
      }
      await this.audit.record(
        {
          action: 'member.role_changed',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'user', id: targetUserId },
          meta: { from: target.role, to: newRole },
          request: ctx.meta,
        },
        trx,
      );
      return true;
    });
    if (changed) await this.publishMembership(ctx.workspaceId, [targetUserId]);
    await this.publishKeys(ctx.workspaceId, revokedKeys);
    return this.member(ctx, targetUserId);
  }

  async removeMember(ctx: TenantContext, targetUserId: string): Promise<void> {
    const { userId } = requireUser(ctx);
    if (targetUserId === userId) {
      throw new AppError(400, 'BAD_REQUEST', 'Use "leave workspace" to remove yourself');
    }
    let revokedKeys: string[] = [];
    await withTransaction(this.db, async (trx) => {
      const rows = await repo.lockMemberships(trx, ctx.workspaceId);
      const actor = rows.find((r) => r.user_id === userId);
      const target = rows.find((r) => r.user_id === targetUserId);
      if (!actor) throw AppError.notFound();
      if (!target) throw AppError.notFound('Member not found');
      if (!canRemoveMember(actor.role, target.role)) {
        throw roleNotAllowed('You cannot remove a member with that role');
      }
      if (target.role === 'owner' && ownerCount(rows) <= 1) throw lastOwner();
      await repo.deleteMembership(trx, ctx.workspaceId, targetUserId);
      revokedKeys = await this.apiKeys.revokeKeysOfMember(
        trx,
        ctx.workspaceId,
        targetUserId,
        'member_removed',
        ctx.meta,
      );
      await this.audit.record(
        {
          action: 'member.removed',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'user', id: targetUserId },
          meta: { role: target.role },
          request: ctx.meta,
        },
        trx,
      );
    });
    await this.publishMembership(ctx.workspaceId, [targetUserId]);
    await this.publishKeys(ctx.workspaceId, revokedKeys);
    await this.memberRemoved(ctx.workspaceId, targetUserId);
  }

  async leave(ctx: TenantContext): Promise<void> {
    const { userId } = requireUser(ctx);
    let revokedKeys: string[] = [];
    await withTransaction(this.db, async (trx) => {
      const rows = await repo.lockMemberships(trx, ctx.workspaceId);
      const actor = rows.find((r) => r.user_id === userId);
      if (!actor) throw AppError.notFound();
      if (actor.role === 'owner' && ownerCount(rows) <= 1) throw lastOwner();
      await repo.deleteMembership(trx, ctx.workspaceId, userId);
      revokedKeys = await this.apiKeys.revokeKeysOfMember(
        trx,
        ctx.workspaceId,
        userId,
        'member_left',
        ctx.meta,
      );
      await this.audit.record(
        {
          action: 'member.left',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'user', id: userId },
          meta: { role: actor.role },
          request: ctx.meta,
        },
        trx,
      );
    });
    await this.publishMembership(ctx.workspaceId, [userId]);
    await this.publishKeys(ctx.workspaceId, revokedKeys);
    await this.memberRemoved(ctx.workspaceId, userId);
  }

  private publishKeys(workspaceId: string, keyIds: readonly string[]): Promise<void> {
    return this.apiKeys.publishRevoked(keyIds.map((keyId) => ({ workspaceId, keyId })));
  }

  /** Owner hands ownership to another member and becomes Admin (password required). */
  async transferOwnership(ctx: TenantContext, input: TransferOwnershipRequest): Promise<void> {
    const { userId } = requireUser(ctx);
    if (input.userId === userId) {
      throw new AppError(400, 'BAD_REQUEST', 'Choose another member to transfer ownership to');
    }
    await this.reauthenticate(ctx, userId, input.password, 'ownership_transfer');
    await withTransaction(this.db, async (trx) => {
      const rows = await repo.lockMemberships(trx, ctx.workspaceId);
      const actor = rows.find((r) => r.user_id === userId);
      const target = rows.find((r) => r.user_id === input.userId);
      if (!actor) throw AppError.notFound();
      if (actor.role !== 'owner') throw roleNotAllowed('Only an owner can transfer ownership');
      if (!target) throw AppError.notFound('Member not found');
      const now = new Date();
      if (target.role !== 'owner') {
        await repo.updateRole(trx, ctx.workspaceId, target.user_id, 'owner', now);
      }
      await repo.updateRole(trx, ctx.workspaceId, userId, 'admin', now);
      await this.audit.record(
        {
          action: 'workspace.ownership_transferred',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'user', id: target.user_id },
          meta: { previousOwner: userId, previousRoleOfNewOwner: target.role },
          request: ctx.meta,
        },
        trx,
      );
    });
    await this.publishMembership(ctx.workspaceId, [userId, input.userId]);
  }
}
