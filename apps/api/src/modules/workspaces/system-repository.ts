import type { Role } from '@resolve/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import { runAsSystem } from '../../infra/tenancy/context.js';
import { resolveThenEnterTenant } from '../../infra/tenancy/system-lookup.js';
import { workspacesRepository, type InviteRow, type WorkspaceRow } from './repository.js';

/** The only cross-tenant reads of the workspaces module, each in an audited system scope. */
export const workspacesSystemRepository = {
  /** The user's live workspaces (one user spans many tenants by design). */
  listWorkspacesOfUser(
    db: Kysely<Database>,
    userId: string,
  ): Promise<(WorkspaceRow & { role: Role })[]> {
    return runAsSystem('list workspaces of the signed-in user', () =>
      db
        .selectFrom('memberships as m')
        .innerJoin('workspaces as w', 'w.id', 'm.workspace_id')
        .selectAll('w')
        .select('m.role')
        .where('m.user_id', '=', userId)
        .where('w.deleted_at', 'is', null)
        .orderBy('w.name')
        .orderBy('w.id')
        .execute(),
    );
  },

  /** Resolves an invite token (its SHA-256): declarative workspace lookup, then a tenant read. */
  /**
   * Workspaces the user owns, soft-deleted ones included: their data stays (and is charged to
   * the account) until purge, so deleting and recreating does not lift MAX_OWNED_WORKSPACES.
   */
  async countOwnedWorkspaces(db: Kysely<Database>, userId: string): Promise<number> {
    return runAsSystem('count workspaces owned by the signed-in user', async () => {
      const row = await db
        .selectFrom('memberships as m')
        .innerJoin('workspaces as w', 'w.id', 'm.workspace_id')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('m.user_id', '=', userId)
        .where('m.role', '=', 'owner')
        .executeTakeFirst();
      return row ? Number(String(row.n)) : 0;
    });
  },

  async findInviteByTokenHash(
    db: Kysely<Database>,
    tokenHash: Buffer,
  ): Promise<InviteRow | undefined> {
    return resolveThenEnterTenant(
      db,
      { by: 'inviteTokenHash', value: tokenHash, reason: 'resolve an invite token' },
      (workspaceId) => workspacesRepository.findInviteByTokenHash(db, workspaceId, tokenHash),
    );
  },
};
