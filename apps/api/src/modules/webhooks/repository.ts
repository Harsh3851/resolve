import { type Insertable, type Kysely, type Selectable, type Updateable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { WebhookEndpointsTable } from '../../infra/mysql/schema-integrations.js';

export type WebhookEndpointRow = Selectable<WebhookEndpointsTable>;

/** Tenant-scoped endpoint access: every query carries `workspace_id` (TenantGuardPlugin). */
export const webhookEndpointsRepository = {
  async insert(db: Kysely<Database>, row: Insertable<WebhookEndpointsTable>): Promise<void> {
    await db.insertInto('webhook_endpoints').values(row).execute();
  },

  list(db: Kysely<Database>, workspaceId: string): Promise<WebhookEndpointRow[]> {
    return db
      .selectFrom('webhook_endpoints')
      .selectAll()
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .orderBy('webhook_endpoints.id')
      .execute();
  },

  listEnabled(db: Kysely<Database>, workspaceId: string): Promise<WebhookEndpointRow[]> {
    return db
      .selectFrom('webhook_endpoints')
      .selectAll()
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .where('webhook_endpoints.enabled', '=', 1)
      .execute();
  },

  async count(db: Kysely<Database>, workspaceId: string): Promise<number> {
    const row = await db
      .selectFrom('webhook_endpoints')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .executeTakeFirst();
    return row ? Number(String(row.n)) : 0;
  },

  find(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
  ): Promise<WebhookEndpointRow | undefined> {
    return db
      .selectFrom('webhook_endpoints')
      .selectAll()
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .where('webhook_endpoints.id', '=', id)
      .executeTakeFirst();
  },

  async update(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
    patch: Updateable<WebhookEndpointsTable>,
  ): Promise<boolean> {
    const r = await db
      .updateTable('webhook_endpoints')
      .set(patch)
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .where('webhook_endpoints.id', '=', id)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  },

  async delete(db: Kysely<Database>, workspaceId: string, id: string): Promise<boolean> {
    const r = await db
      .deleteFrom('webhook_endpoints')
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .where('webhook_endpoints.id', '=', id)
      .executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  },

  /** Records a dead delivery; returns the new consecutive count (atomic increment). */
  async incrementFailures(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
    now: Date,
  ): Promise<number> {
    await db
      .updateTable('webhook_endpoints')
      .set((eb) => ({
        consecutive_failures: eb('webhook_endpoints.consecutive_failures', '+', 1),
        updated_at: now,
      }))
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .where('webhook_endpoints.id', '=', id)
      .execute();
    const row = await webhookEndpointsRepository.find(db, workspaceId, id);
    return row?.consecutive_failures ?? 0;
  },

  async resetFailures(db: Kysely<Database>, workspaceId: string, id: string): Promise<void> {
    await db
      .updateTable('webhook_endpoints')
      .set({ consecutive_failures: 0 })
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .where('webhook_endpoints.id', '=', id)
      .where('webhook_endpoints.consecutive_failures', '>', 0)
      .execute();
  },

  /** Disables an enabled endpoint; false when it was already disabled (notify once). */
  async disable(
    db: Kysely<Database>,
    workspaceId: string,
    id: string,
    reason: 'gone' | 'failing' | 'manual',
    now: Date,
  ): Promise<boolean> {
    const r = await db
      .updateTable('webhook_endpoints')
      .set({ enabled: 0, disabled_reason: reason, disabled_at: now, updated_at: now })
      .where('webhook_endpoints.workspace_id', '=', workspaceId)
      .where('webhook_endpoints.id', '=', id)
      .where('webhook_endpoints.enabled', '=', 1)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  },
};
