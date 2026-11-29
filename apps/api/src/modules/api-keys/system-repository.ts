import type { Kysely } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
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
};
