import type { Role } from '@resolve/shared';
import type { Insertable, Kysely, Selectable, Updateable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { InvitesTable, MembershipsTable, WorkspacesTable } from '../../infra/mysql/schema.js';

export type WorkspaceRow = Selectable<WorkspacesTable>;
export type MembershipRow = Selectable<MembershipsTable>;
export type InviteRow = Selectable<InvitesTable>;

export interface MemberRow {
  user_id: string;
  role: Role;
  created_at: Date;
  email: string;
  display_name: string;
  email_verified_at: Date | null;
}

/**
 * Tenant tables of the workspaces module. Every method filters by the workspace id it is
 * given; the Kysely tenant guard additionally requires that id to be the current tenant scope.
 * Cross-tenant reads live in system-repository.ts.
 */
export const workspacesRepository = {
  async insertWorkspace(db: Kysely<Database>, row: Insertable<WorkspacesTable>): Promise<void> {
    await db.insertInto('workspaces').values(row).execute();
  },

  findWorkspace(db: Kysely<Database>, id: string): Promise<WorkspaceRow | undefined> {
    return db
      .selectFrom('workspaces')
      .selectAll()
      .where('workspaces.id', '=', id)
      .where('workspaces.deleted_at', 'is', null)
      .executeTakeFirst();
  },

  async updateWorkspace(
    db: Kysely<Database>,
    id: string,
    patch: Updateable<WorkspacesTable>,
  ): Promise<void> {
    await db
      .updateTable('workspaces')
      .set(patch)
      .where('workspaces.id', '=', id)
      .where('workspaces.deleted_at', 'is', null)
      .execute();
  },

  /** Membership of a user in a live (not soft-deleted) workspace. */
  findActiveMembership(
    db: Kysely<Database>,
    workspaceId: string,
    userId: string,
  ): Promise<{ role: Role } | undefined> {
    return db
      .selectFrom('memberships as m')
      .innerJoin('workspaces as w', (j) =>
        j.onRef('w.id', '=', 'm.workspace_id').on('w.id', '=', workspaceId),
      )
      .select('m.role')
      .where('m.workspace_id', '=', workspaceId)
      .where('m.user_id', '=', userId)
      .where('w.deleted_at', 'is', null)
      .executeTakeFirst();
  },

  /** Creation time and whether an owner has a verified email (outbound mail rules, review H2). */
  async outboundProfile(
    db: Kysely<Database>,
    id: string,
  ): Promise<
    | {
        createdAt: Date;
        verifiedOwner: boolean;
        ownerUserId: string | null;
        ownerCreatedAt: Date | null;
        ownerEmail: string | null;
      }
    | undefined
  > {
    const ws = await db
      .selectFrom('workspaces')
      .select('workspaces.created_at')
      .where('workspaces.id', '=', id)
      .where('workspaces.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!ws) return undefined;
    const owners = await db
      .selectFrom('memberships')
      .innerJoin('users', 'users.id', 'memberships.user_id')
      .select(['memberships.user_id', 'users.email_verified_at', 'users.created_at', 'users.email'])
      .where('memberships.workspace_id', '=', id)
      .where('memberships.role', '=', 'owner')
      .orderBy('memberships.user_id')
      .execute();
    const verified = owners.find((o) => o.email_verified_at !== null);
    return {
      createdAt: ws.created_at,
      verifiedOwner: verified !== undefined,
      // The account charged for the workspace's outbound mail (re-review RH1).
      ownerUserId: (verified ?? owners[0])?.user_id ?? null,
      ownerCreatedAt: (verified ?? owners[0])?.created_at ?? null,
      ownerEmail: (verified ?? owners[0])?.email ?? null,
    };
  },

  /** Who created an API key of this workspace (replies sent with it are charged to them, RH1). */
  async apiKeyCreator(
    db: Kysely<Database>,
    workspaceId: string,
    keyId: string,
  ): Promise<string | null> {
    const row = await db
      .selectFrom('api_keys')
      .select('api_keys.created_by')
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.id', '=', keyId)
      .executeTakeFirst();
    return row?.created_by ?? null;
  },

  async workspaceIsLive(db: Kysely<Database>, id: string): Promise<boolean> {
    const row = await db
      .selectFrom('workspaces')
      .select('workspaces.id')
      .where('workspaces.id', '=', id)
      .where('workspaces.deleted_at', 'is', null)
      .executeTakeFirst();
    return row !== undefined;
  },

  /** Locks every membership row of the workspace (PK order), serialising membership changes. */
  lockMemberships(db: Kysely<Database>, workspaceId: string): Promise<MembershipRow[]> {
    return db
      .selectFrom('memberships')
      .selectAll()
      .where('memberships.workspace_id', '=', workspaceId)
      .orderBy('memberships.user_id')
      .forUpdate()
      .execute();
  },

  async insertMembership(db: Kysely<Database>, row: Insertable<MembershipsTable>): Promise<void> {
    await db.insertInto('memberships').values(row).execute();
  },

  async updateRole(
    db: Kysely<Database>,
    workspaceId: string,
    userId: string,
    role: Role,
    now: Date,
  ): Promise<void> {
    await db
      .updateTable('memberships')
      .set({ role, updated_at: now })
      .where('memberships.workspace_id', '=', workspaceId)
      .where('memberships.user_id', '=', userId)
      .execute();
  },

  async deleteMembership(db: Kysely<Database>, workspaceId: string, userId: string): Promise<void> {
    await db
      .deleteFrom('memberships')
      .where('memberships.workspace_id', '=', workspaceId)
      .where('memberships.user_id', '=', userId)
      .execute();
  },

  listMembers(
    db: Kysely<Database>,
    workspaceId: string,
    userId?: string,
    /** `activeOnly`: leave out disabled accounts (notification recipients). */
    opts: { activeOnly?: boolean } = {},
  ): Promise<MemberRow[]> {
    let q = db
      .selectFrom('memberships as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select([
        'm.user_id',
        'm.role',
        'm.created_at',
        'u.email',
        'u.display_name',
        'u.email_verified_at',
      ])
      .where('m.workspace_id', '=', workspaceId);
    if (userId) q = q.where('m.user_id', '=', userId);
    if (opts.activeOnly) q = q.where('u.disabled_at', 'is', null);
    return q.orderBy('m.created_at').orderBy('m.user_id').execute();
  },

  async insertInvite(db: Kysely<Database>, row: Insertable<InvitesTable>): Promise<void> {
    await db.insertInto('invites').values(row).execute();
  },

  /** Newest first; keyset page of ids below `before` (index (workspace_id, created_at) / PK). */
  listInvites(
    db: Kysely<Database>,
    workspaceId: string,
    page: { before?: string; limit: number },
  ): Promise<InviteRow[]> {
    let q = db.selectFrom('invites').selectAll().where('invites.workspace_id', '=', workspaceId);
    if (page.before) q = q.where('invites.id', '<', page.before);
    return q.orderBy('invites.id', 'desc').limit(page.limit).execute();
  },

  findInvite(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
  ): Promise<InviteRow | undefined> {
    return db
      .selectFrom('invites')
      .selectAll()
      .where('invites.workspace_id', '=', workspaceId)
      .where('invites.id', '=', id)
      .executeTakeFirst();
  },

  findInviteForUpdate(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
  ): Promise<InviteRow | undefined> {
    return db
      .selectFrom('invites')
      .selectAll()
      .where('invites.workspace_id', '=', workspaceId)
      .where('invites.id', '=', id)
      .forUpdate()
      .executeTakeFirst();
  },

  findInviteByTokenHash(
    db: Kysely<Database>,
    workspaceId: string,
    tokenHash: Buffer,
  ): Promise<InviteRow | undefined> {
    return db
      .selectFrom('invites')
      .selectAll()
      .where('invites.workspace_id', '=', workspaceId)
      .where('invites.token_hash', '=', tokenHash)
      .executeTakeFirst();
  },

  async revokePendingInvites(
    db: Kysely<Database>,
    workspaceId: string,
    now: Date,
    email?: string,
  ): Promise<void> {
    let q = db
      .updateTable('invites')
      .set({ revoked_at: now })
      .where('invites.workspace_id', '=', workspaceId)
      .where('invites.accepted_at', 'is', null)
      .where('invites.revoked_at', 'is', null);
    if (email !== undefined) q = q.where('invites.email', '=', email);
    await q.execute();
  },

  async updateInvite(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
    patch: Updateable<InvitesTable>,
  ): Promise<void> {
    await db
      .updateTable('invites')
      .set(patch)
      .where('invites.workspace_id', '=', workspaceId)
      .where('invites.id', '=', id)
      .execute();
  },
};
