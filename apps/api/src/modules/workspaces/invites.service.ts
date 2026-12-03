import {
  canAssignRole,
  type AcceptInviteNewUserRequest,
  type CreateInviteRequest,
  type Invite,
  type InviteListResponse,
  type ListPageQuery,
  type InvitePreviewResponse,
  type WorkspaceWithRole,
} from '@resolve/shared';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { ulid } from '../../infra/ids.js';
import { MailQuotaError } from '../../infra/mail/guarded-mailer.js';
import type { Mailer } from '../../infra/mail/mailer.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { linkWithToken, mailTemplates } from '../../infra/mail/templates.js';
import type { SystemEventBus } from '../../infra/mongo/system-events.js';
import type { Database } from '../../infra/mysql/db.js';
import { isDuplicateKey, withTransaction } from '../../infra/mysql/transactions.js';
import { randomToken, sha256 } from '../../infra/security/tokens.js';
import { runInTenant, toWorkspaceId, type WorkspaceId } from '../../infra/tenancy/context.js';
import { actorOf, type AuditService } from '../audit/service.js';
import type { AuthService, IssuedSession } from '../auth/service.js';
import type { RequestMeta, TenantContext, UserContext } from '../context.js';
import { workspacesRepository as repo, type InviteRow } from './repository.js';
import { toWorkspace } from './service.js';
import { workspacesSystemRepository } from './system-repository.js';

export const INVITE_TTL_MS = 7 * 86_400_000;

/** Invite quotas (review H1); durable and shared across instances. */
export interface InviteLimits {
  perSenderHour: number;
  /** Senders whose account is younger than 24 h. */
  newSenderHour: number;
  perWorkspaceDay: number;
}
export const DEFAULT_INVITE_LIMITS: InviteLimits = {
  perSenderHour: 20,
  newSenderHour: 5,
  perWorkspaceDay: 100,
};
const HOUR = 3_600_000;
const DAY = 86_400_000;

function statusOf(r: InviteRow, now = Date.now()): Invite['status'] {
  if (r.accepted_at) return 'accepted';
  if (r.revoked_at) return 'revoked';
  if (r.expires_at.getTime() <= now) return 'expired';
  return 'pending';
}

function toInvite(r: InviteRow): Invite {
  return {
    id: r.id,
    email: r.email,
    role: r.role,
    status: statusOf(r),
    invitedBy: r.invited_by,
    expiresAt: r.expires_at.toISOString(),
    createdAt: r.created_at.toISOString(),
  };
}

const tokenInvalid = () =>
  AppError.withReason(
    400,
    'BAD_REQUEST',
    'TOKEN_INVALID',
    'This invitation is invalid or has expired',
  );

export class InvitesService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly events: SystemEventBus,
    private readonly mailer: Mailer,
    private readonly appBaseUrl: string,
    private readonly logger: Logger,
    private readonly quotas: QuotaStore,
    private readonly limits: InviteLimits = DEFAULT_INVITE_LIMITS,
  ) {}

  /**
   * Atomically reserves one invite from the sender's hourly and the workspace's daily quota
   * (429 when either is full; concurrent bursts cannot exceed them, re-review RH2). Returns a
   * refund for when the invite is not created or not delivered.
   */
  private async reserveQuota(
    workspaceId: string,
    senderId: string,
    senderCreatedAt: string,
  ): Promise<() => Promise<void>> {
    const young = Date.now() - Date.parse(senderCreatedAt) < DAY;
    const senderKey = `invite:sender:${senderId}`;
    const wsKey = `invite:ws:${workspaceId}`;
    const senderLimit = young ? this.limits.newSenderHour : this.limits.perSenderHour;
    const refused = () =>
      new AppError(429, 'RATE_LIMITED', 'Invitation limit reached; try again later');
    // Refunds go to the windows the units were taken in (delivery can cross a boundary).
    const at = Date.now();
    if (!(await this.quotas.reserve(senderKey, HOUR, senderLimit, at))) throw refused();
    if (!(await this.quotas.reserve(wsKey, DAY, this.limits.perWorkspaceDay, at))) {
      await this.quotas.refund(senderKey, HOUR, at);
      throw refused();
    }
    return async () => {
      try {
        await Promise.all([
          this.quotas.refund(senderKey, HOUR, at),
          this.quotas.refund(wsKey, DAY, at),
        ]);
      } catch (err) {
        this.logger.warn({ err }, 'invite quota refund failed');
      }
    };
  }

  async list(ctx: TenantContext, page: ListPageQuery): Promise<InviteListResponse> {
    const rows = await repo.listInvites(this.db, ctx.workspaceId, {
      limit: page.limit + 1,
      ...(page.before ? { before: page.before } : {}),
    });
    const items = rows.slice(0, page.limit);
    return {
      invites: items.map(toInvite),
      nextBefore: rows.length > page.limit ? (items.at(-1)?.id ?? null) : null,
    };
  }

  /**
   * Creates a single-use invite (256-bit token, stored hashed, 7 days) and emails it. If the
   * email cannot be delivered the invite is revoked again and 503 is returned: no invite
   * exists that nobody received.
   */
  async create(ctx: TenantContext, input: CreateInviteRequest): Promise<Invite> {
    if (ctx.principal.kind !== 'user' || !ctx.role) throw AppError.forbidden();
    const inviterId = ctx.principal.userId;
    if (!ctx.principal.emailVerified) {
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'EMAIL_NOT_VERIFIED',
        'Verify your email address before inviting members',
      );
    }
    if (!canAssignRole(ctx.role, input.role)) {
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'ROLE_NOT_ALLOWED',
        'You cannot invite members with that role',
      );
    }
    const inviter = await this.auth.findUser(inviterId);
    if (!inviter) throw AppError.unauthenticated();
    const refundQuota = await this.reserveQuota(ctx.workspaceId, inviterId, inviter.createdAt);
    const token = randomToken();
    const now = new Date();
    const id = ulid();
    let workspace;
    try {
      workspace = await this.insertInvite(ctx, inviterId, input, id, token, now);
    } catch (err) {
      await refundQuota();
      throw err;
    }
    try {
      await this.mailer.send(
        mailTemplates.invite(
          input.email,
          workspace.name,
          inviter.displayName,
          input.role,
          linkWithToken(this.appBaseUrl, '/invite', token),
        ),
      );
    } catch (err) {
      this.logger.error({ err, inviteId: id }, 'invite email delivery failed');
      await refundQuota(); // nobody received it
      await withTransaction(this.db, async (trx) => {
        await repo.updateInvite(trx, ctx.workspaceId, id, { revoked_at: new Date() });
        await this.audit.record(
          {
            action: 'invite.delivery_failed',
            workspaceId: ctx.workspaceId,
            actor: { type: 'system' },
            target: { type: 'invite', id },
            request: ctx.meta,
          },
          trx,
        );
      });
      if (err instanceof MailQuotaError && err.quota === 'recipient') {
        throw new AppError(429, 'RATE_LIMITED', 'Too many emails to this address; try again later');
      }
      throw AppError.withReason(
        503,
        'SERVICE_UNAVAILABLE',
        'EMAIL_DELIVERY_FAILED',
        'The invitation email could not be sent; try again later',
      );
    }
    const created = await repo.findInvite(this.db, ctx.workspaceId, id);
    if (!created) throw new Error('invite vanished after insert');
    return toInvite(created);
  }

  /** Inserts the invite (replacing a pending one for the same email) and audits it. */
  private insertInvite(
    ctx: TenantContext,
    inviterId: string,
    input: CreateInviteRequest,
    id: string,
    token: string,
    now: Date,
  ) {
    return withTransaction(this.db, async (trx) => {
      const ws = await repo.findWorkspace(trx, ctx.workspaceId);
      if (!ws) throw AppError.notFound();
      // Serialise invite/membership changes of this workspace.
      await repo.lockMemberships(trx, ctx.workspaceId);
      const members = await repo.listMembers(trx, ctx.workspaceId);
      if (members.some((m) => m.email === input.email)) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'ALREADY_MEMBER',
          'That person is already a member of this workspace',
        );
      }
      await repo.revokePendingInvites(trx, ctx.workspaceId, now, input.email);
      await repo.insertInvite(trx, {
        id,
        workspace_id: ctx.workspaceId,
        email: input.email,
        role: input.role,
        token_hash: sha256(token),
        invited_by: inviterId,
        expires_at: new Date(now.getTime() + INVITE_TTL_MS),
        created_at: now,
      });
      await this.audit.record(
        {
          action: 'invite.created',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'invite', id },
          meta: { email: input.email, role: input.role },
          request: ctx.meta,
        },
        trx,
      );
      return ws;
    });
  }

  async revoke(ctx: TenantContext, inviteId: string): Promise<void> {
    await withTransaction(this.db, async (trx) => {
      const invite = await repo.findInviteForUpdate(trx, ctx.workspaceId, inviteId);
      if (!invite) throw AppError.notFound('Invite not found');
      // Same rule as creating it: nobody revokes an invite for a role above their own (L5).
      if (!ctx.role || !canAssignRole(ctx.role, invite.role)) {
        throw AppError.withReason(
          403,
          'FORBIDDEN',
          'ROLE_NOT_ALLOWED',
          'You cannot revoke an invitation for that role',
        );
      }
      if (invite.accepted_at) {
        throw new AppError(409, 'CONFLICT', 'The invitation was already accepted');
      }
      if (invite.revoked_at) return;
      await repo.updateInvite(trx, ctx.workspaceId, inviteId, { revoked_at: new Date() });
      await this.audit.record(
        {
          action: 'invite.revoked',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'invite', id: inviteId },
          meta: { email: invite.email },
          request: ctx.meta,
        },
        trx,
      );
    });
  }

  /** Resolves a token to a pending invite (cross-tenant lookup by hash, system scope). */
  private async pendingInvite(token: string): Promise<{ invite: InviteRow; ws: WorkspaceId }> {
    const invite = await workspacesSystemRepository.findInviteByTokenHash(this.db, sha256(token));
    if (!invite || statusOf(invite) !== 'pending') throw tokenInvalid();
    return { invite, ws: toWorkspaceId(invite.workspace_id) };
  }

  async preview(token: string): Promise<InvitePreviewResponse> {
    const { invite, ws } = await this.pendingInvite(token);
    const workspace = await runInTenant({ workspaceId: ws }, () => repo.findWorkspace(this.db, ws));
    if (!workspace) throw tokenInvalid();
    const account = await this.auth.findUserByEmail(invite.email);
    return {
      workspaceName: workspace.name,
      role: invite.role,
      email: invite.email,
      expiresAt: invite.expires_at.toISOString(),
      accountExists: account !== undefined,
    };
  }

  /** Re-checks the invite under a row lock inside the accepting transaction (single use). */
  private async lockPending(
    trx: Kysely<Database>,
    ws: WorkspaceId,
    id: string,
  ): Promise<InviteRow> {
    const invite = await repo.findInviteForUpdate(trx, ws, id);
    if (!invite || statusOf(invite) !== 'pending') throw tokenInvalid();
    if (!(await repo.findWorkspace(trx, ws))) throw tokenInvalid();
    return invite;
  }

  /** Accepts as the signed-in user; the invite must have been sent to the user's email. */
  async accept(ctx: UserContext, token: string): Promise<WorkspaceWithRole> {
    const { invite: found, ws } = await this.pendingInvite(token);
    const user = await this.auth.findUser(ctx.userId);
    if (!user) throw AppError.unauthenticated();
    if (user.email !== found.email) {
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'INVITE_EMAIL_MISMATCH',
        'This invitation was sent to a different email address',
      );
    }
    const result = await runInTenant({ workspaceId: ws, userId: ctx.userId }, () =>
      withTransaction(this.db, async (trx) => {
        const invite = await this.lockPending(trx, ws, found.id);
        const now = new Date();
        const rows = await repo.lockMemberships(trx, ws);
        const existing = rows.find((r) => r.user_id === ctx.userId);
        if (!existing) {
          await repo.insertMembership(trx, {
            workspace_id: ws,
            user_id: ctx.userId,
            role: invite.role,
            created_at: now,
            updated_at: now,
          });
        }
        await repo.updateInvite(trx, ws, invite.id, { accepted_at: now, accepted_by: ctx.userId });
        await this.auth.markEmailVerified(trx, ctx.userId, now);
        await this.audit.record(
          {
            action: 'invite.accepted',
            workspaceId: ws,
            actor: { type: 'user', id: ctx.userId },
            target: { type: 'invite', id: invite.id },
            meta: { role: invite.role, alreadyMember: existing !== undefined },
            request: ctx.meta,
          },
          trx,
        );
        const workspace = await repo.findWorkspace(trx, ws);
        if (!workspace) throw tokenInvalid();
        return { workspace: toWorkspace(workspace), role: existing?.role ?? invite.role };
      }),
    );
    await this.events.publish({ type: 'membership.changed', workspaceId: ws, userId: ctx.userId });
    await this.auth.publishUserChanged(ctx.userId);
    return result;
  }

  /** Creates the invited account (email proven by the link), joins the workspace and signs in. */
  async acceptAsNewUser(
    input: AcceptInviteNewUserRequest,
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    const { invite: found, ws } = await this.pendingInvite(input.token);
    const accountExists = () =>
      AppError.withReason(
        409,
        'CONFLICT',
        'ACCOUNT_EXISTS',
        'An account already exists for this email; sign in to accept the invitation',
      );
    if (await this.auth.findUserByEmail(found.email)) throw accountExists();
    const passwordHash = await this.auth.hashPassword(input.password);
    let outcome: { userId: string; family: Awaited<ReturnType<AuthService['startFamily']>> };
    try {
      outcome = await runInTenant({ workspaceId: ws }, () =>
        withTransaction(this.db, async (trx) => {
          const invite = await this.lockPending(trx, ws, found.id);
          const now = new Date();
          const userId = await this.auth.insertVerifiedUser(
            trx,
            { email: invite.email, displayName: input.displayName, passwordHash },
            now,
          );
          await repo.lockMemberships(trx, ws);
          await repo.insertMembership(trx, {
            workspace_id: ws,
            user_id: userId,
            role: invite.role,
            created_at: now,
            updated_at: now,
          });
          await repo.updateInvite(trx, ws, invite.id, { accepted_at: now, accepted_by: userId });
          await this.audit.record(
            {
              action: 'invite.accepted',
              workspaceId: ws,
              actor: { type: 'user', id: userId },
              target: { type: 'invite', id: invite.id },
              meta: { role: invite.role, newAccount: true },
              request: meta,
            },
            trx,
          );
          const family = await this.auth.startFamily(trx, userId, meta, now);
          return { userId, family };
        }),
      );
    } catch (err) {
      if (isDuplicateKey(err, 'uq_users_email')) throw accountExists();
      throw err;
    }
    await this.events.publish({
      type: 'membership.changed',
      workspaceId: ws,
      userId: outcome.userId,
    });
    return this.auth.issue(outcome.userId, outcome.family);
  }
}
