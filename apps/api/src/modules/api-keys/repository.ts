import type { Insertable, Kysely, Selectable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { ApiKeysTable } from '../../infra/mysql/schema.js';

export type ApiKeyRow = Selectable<ApiKeysTable>;

export const apiKeysRepository = {
  async insert(db: Kysely<Database>, row: Insertable<ApiKeysTable>): Promise<void> {
    await db.insertInto('api_keys').values(row).execute();
  },

  /** Newest first; keyset page of ids below `before`. */
  list(
    db: Kysely<Database>,
    workspaceId: string,
    page: { before?: string; limit: number },
  ): Promise<ApiKeyRow[]> {
    let q = db.selectFrom('api_keys').selectAll().where('api_keys.workspace_id', '=', workspaceId);
    if (page.before) q = q.where('api_keys.id', '<', page.before);
    return q.orderBy('api_keys.id', 'desc').limit(page.limit).execute();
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

  /** Revokes the live keys minted by `userId` in one workspace; returns their ids. */
  async revokeByCreator(
    db: Kysely<Database>,
    workspaceId: string,
    userId: string,
    now: Date,
  ): Promise<string[]> {
    const rows = await db
      .selectFrom('api_keys')
      .select('api_keys.id')
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.created_by', '=', userId)
      .where('api_keys.revoked_at', 'is', null)
      .execute();
    if (rows.length === 0) return [];
    await db
      .updateTable('api_keys')
      .set({ revoked_at: now })
      .where('api_keys.workspace_id', '=', workspaceId)
      .where('api_keys.created_by', '=', userId)
      .where('api_keys.revoked_at', 'is', null)
      .execute();
    return rows.map((r) => r.id);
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
