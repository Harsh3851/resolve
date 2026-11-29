import type { Insertable, Kysely, Selectable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { ApiKeysTable } from '../../infra/mysql/schema.js';

export type ApiKeyRow = Selectable<ApiKeysTable>;

export const apiKeysRepository = {
  async insert(db: Kysely<Database>, row: Insertable<ApiKeysTable>): Promise<void> {
    await db.insertInto('api_keys').values(row).execute();
  },

  /** Newest first (sorted in memory: the tenant guard rejects ORDER BY ... DESC, see PROGRESS). */
  async list(db: Kysely<Database>, workspaceId: string): Promise<ApiKeyRow[]> {
    const rows = await db
      .selectFrom('api_keys')
      .selectAll()
      .where('api_keys.workspace_id', '=', workspaceId)
      .orderBy('api_keys.id')
      .execute();
    return rows.reverse();
  },

  find(db: Kysely<Database>, workspaceId: string, id: string): Promise<ApiKeyRow | undefined> {
    return db
      .selectFrom('api_keys')
      .selectAll()
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.id', '=', id)
      .executeTakeFirst();
  },

  findByHash(
    db: Kysely<Database>,
    workspaceId: string,
    keyHash: Buffer,
  ): Promise<ApiKeyRow | undefined> {
    return db
      .selectFrom('api_keys')
      .selectAll()
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.key_hash', '=', keyHash)
      .executeTakeFirst();
  },

  async revoke(db: Kysely<Database>, workspaceId: string, id: string, now: Date): Promise<boolean> {
    const r = await db
      .updateTable('api_keys')
      .set({ revoked_at: now })
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.id', '=', id)
      .where('api_keys.revoked_at', 'is', null)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  },

  async revokeAll(db: Kysely<Database>, workspaceId: string, now: Date): Promise<void> {
    await db
      .updateTable('api_keys')
      .set({ revoked_at: now })
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.revoked_at', 'is', null)
      .execute();
  },

  async touch(db: Kysely<Database>, workspaceId: string, id: string, now: Date): Promise<void> {
    await db
      .updateTable('api_keys')
      .set({ last_used_at: now })
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.id', '=', id)
      .execute();
  },
};
