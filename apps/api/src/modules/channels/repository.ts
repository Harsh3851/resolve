import type { Insertable, Kysely, Selectable, Updateable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { ChannelsTable } from '../../infra/mysql/schema-ticketing.js';

export type ChannelRow = Selectable<ChannelsTable>;

/** Tenant-scoped channel access: every query carries `workspace_id` (TenantGuardPlugin). */
export const channelsRepository = {
  async insert(db: Kysely<Database>, row: Insertable<ChannelsTable>): Promise<void> {
    await db.insertInto('channels').values(row).execute();
  },

  /** Oldest first (ORDER BY ... ASC; the guard currently rejects DESC, see PROGRESS). */
  list(db: Kysely<Database>, workspaceId: string): Promise<ChannelRow[]> {
    return db
      .selectFrom('channels')
      .selectAll()
      .where('channels.workspace_id', '=', workspaceId)
      .orderBy('channels.id')
      .execute();
  },

  find(db: Kysely<Database>, workspaceId: string, id: string): Promise<ChannelRow | undefined> {
    return db
      .selectFrom('channels')
      .selectAll()
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.id', '=', id)
      .executeTakeFirst();
  },

  findByRouteKeyHash(
    db: Kysely<Database>,
    workspaceId: string,
    hash: Buffer,
  ): Promise<ChannelRow | undefined> {
    return db
      .selectFrom('channels')
      .selectAll()
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.route_key_hash', '=', hash)
      .where('channels.enabled', '=', 1)
      .executeTakeFirst();
  },

  findByAddressKey(
    db: Kysely<Database>,
    workspaceId: string,
    addressKey: string,
  ): Promise<ChannelRow | undefined> {
    return db
      .selectFrom('channels')
      .selectAll()
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.address_key', '=', addressKey)
      .where('channels.enabled', '=', 1)
      .executeTakeFirst();
  },

  firstEnabled(db: Kysely<Database>, workspaceId: string): Promise<ChannelRow | undefined> {
    return db
      .selectFrom('channels')
      .selectAll()
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.enabled', '=', 1)
      .orderBy('channels.id')
      .limit(1)
      .executeTakeFirst();
  },

  async update(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
    patch: Updateable<ChannelsTable>,
  ): Promise<boolean> {
    const r = await db
      .updateTable('channels')
      .set(patch)
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.id', '=', id)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  },

  async delete(db: Kysely<Database>, workspaceId: string, id: string): Promise<boolean> {
    const r = await db
      .deleteFrom('channels')
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.id', '=', id)
      .executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  },
};
