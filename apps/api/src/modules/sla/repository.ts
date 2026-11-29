import type { Kysely, Selectable } from 'kysely';
import type { TicketPriority } from '@resolve/shared';
import type { Database } from '../../infra/mysql/db.js';
import type { SlaPoliciesTable } from '../../infra/mysql/schema-ticketing.js';

export type SlaPolicyRow = Selectable<SlaPoliciesTable>;

export const slaRepository = {
  /** Unordered; the service sorts by priority rank (the guard rejects ORDER BY ... DESC). */
  list(db: Kysely<Database>, workspaceId: string): Promise<SlaPolicyRow[]> {
    return db
      .selectFrom('sla_policies')
      .selectAll()
      .where('sla_policies.workspace_id', '=', workspaceId)
      .execute();
  },

  find(
    db: Kysely<Database>,
    workspaceId: string,
    priority: TicketPriority,
  ): Promise<SlaPolicyRow | undefined> {
    return db
      .selectFrom('sla_policies')
      .selectAll()
      .where('sla_policies.workspace_id', '=', workspaceId)
      .where('sla_policies.priority', '=', priority)
      .executeTakeFirst();
  },

  /** INSERT ... ON DUPLICATE KEY UPDATE on (workspace_id, priority). */
  async upsert(
    db: Kysely<Database>,
    row: {
      id: string;
      workspace_id: string;
      priority: TicketPriority;
      first_response_mins: number;
      resolution_mins: number;
      now: Date;
    },
  ): Promise<void> {
    await db
      .insertInto('sla_policies')
      .values({
        id: row.id,
        workspace_id: row.workspace_id,
        priority: row.priority,
        first_response_mins: row.first_response_mins,
        resolution_mins: row.resolution_mins,
        created_at: row.now,
        updated_at: row.now,
      })
      .onDuplicateKeyUpdate({
        first_response_mins: row.first_response_mins,
        resolution_mins: row.resolution_mins,
        updated_at: row.now,
      })
      .execute();
  },

  async delete(
    db: Kysely<Database>,
    workspaceId: string,
    priority: TicketPriority,
  ): Promise<boolean> {
    const r = await db
      .deleteFrom('sla_policies')
      .where('sla_policies.workspace_id', '=', workspaceId)
      .where('sla_policies.priority', '=', priority)
      .executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  },
};
