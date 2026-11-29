import type { Kysely } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import { runAsSystem } from '../../infra/tenancy/context.js';
import { resolveThenEnterTenant } from '../../infra/tenancy/system-lookup.js';
import { apiKeysRepository, type ApiKeyRow } from './repository.js';

/**
 * A presented API key names no workspace: resolve the workspace from the key hash (declarative,
 * audited system lookup), then read the key inside that workspace's tenant scope.
 */
export const apiKeysSystemRepository = {
  async findByHash(db: Kysely<Database>, keyHash: Buffer): Promise<ApiKeyRow | undefined> {
    return resolveThenEnterTenant(
      db,
      { by: 'apiKeyHash', value: keyHash, reason: 'authenticate an API key by its hash' },
      (workspaceId) => apiKeysRepository.findByHash(db, workspaceId, keyHash),
    );
  },

  /**
   * Revokes every live key minted by `userId` in any workspace (a password reset proves control
   * of the mailbox and ends anything a pre-account hijacker created, review M1). A user spans
   * tenants, so this is an audited system-scope operation; returns (workspace, key) pairs.
   */
  revokeAllByCreator(
    db: Kysely<Database>,
    userId: string,
    now: Date,
  ): Promise<{ workspace_id: string; id: string }[]> {
    return runAsSystem('revoke API keys of a user after a password reset', async () => {
      const rows = await db
        .selectFrom('api_keys')
        .select(['api_keys.workspace_id', 'api_keys.id'])
        .where('api_keys.created_by', '=', userId)
        .where('api_keys.revoked_at', 'is', null)
        .execute();
      if (rows.length > 0) {
        await db
          .updateTable('api_keys')
          .set({ revoked_at: now })
          .where('api_keys.created_by', '=', userId)
          .where('api_keys.revoked_at', 'is', null)
          .execute();
      }
      return rows;
    });
  },
};
