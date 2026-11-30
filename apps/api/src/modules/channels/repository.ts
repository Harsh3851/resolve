import type { Insertable, Kysely, Selectable, Updateable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { ChannelsTable } from '../../infra/mysql/schema-ticketing.js';

export type ChannelRow = Selectable<ChannelsTable>;

/** Tenant-scoped channel access: every query carries `workspace_id` (TenantGuardPlugin). */
export const channelsRepository = {
  async insert(db: Kysely<Database>, row: Insertable<ChannelsTable>): Promise<void> {
    await db.insertInto('channels').values(row).execute();
  },

  /**
   * Live channels, oldest first. Deleted channels stay as tombstones (enabled = 0) so their
   * address key is never reused (review H1); they are invisible to every read below.
   */
  list(db: Kysely<Database>, workspaceId: string): Promise<ChannelRow[]> {
    return db
      .selectFrom('channels')
      .selectAll()
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.enabled', '=', 1)
      .orderBy('channels.id')
      .execute();
  },

  find(db: Kysely<Database>, workspaceId: string, id: string): Promise<ChannelRow | undefined> {
    return db
      .selectFrom('channels')
      .selectAll()
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.id', '=', id)
      .where('channels.enabled', '=', 1)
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

  /**
   * Tombstones a channel: disabled, webhook secrets wiped, address key kept forever (unique
   * index), so no workspace can ever claim the key and receive this channel's mail (review H1).
   */
  async tombstone(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
    now: Date,
  ): Promise<boolean> {
    const r = await db
      .updateTable('channels')
      .set({
        enabled: 0,
        route_key_hash: null,
        basic_auth_hash: null,
        signing_secret_enc: null,
        updated_at: now,
      })
      .where('channels.workspace_id', '=', workspaceId)
      .where('channels.id', '=', id)
      .where('channels.enabled', '=', 1)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  },
};
