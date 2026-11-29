import type { AuditLogEntry } from '@resolve/shared';
import type { Insertable, Kysely, Selectable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { AuditLogsTable } from '../../infra/mysql/schema.js';

type Row = Selectable<AuditLogsTable>;

export function toAuditEntry(r: Row): AuditLogEntry {
  return {
    id: r.id,
    action: r.action as AuditLogEntry['action'],
    actorType: r.actor_type,
    actorId: r.actor_id,
    targetType: r.target_type,
    targetId: r.target_id,
    meta: r.meta,
    ip: r.ip,
    requestId: r.request_id,
    createdAt: r.created_at.toISOString(),
  };
}

/** Append-only by construction: insert and read, no update/delete methods (AppendOnlyPlugin). */
export const auditRepository = {
  async insert(db: Kysely<Database>, row: Insertable<AuditLogsTable>): Promise<void> {
    await db.insertInto('audit_logs').values(row).execute();
  },

  /**
   * Workspace entries older than `before`, newest first (ULID order = time order). Tenant
   * scope required. The tenant guard currently rejects Kysely's `ORDER BY ... DESC` node, so
   * the page is read as the LAST `limit` rows in ascending order (count, then offset) on the
   * (workspace_id, id) index and reversed; one `ORDER BY id DESC LIMIT n` query replaces this
   * once the guard accepts the direction keyword (tracked in PROGRESS).
   */
  async list(
    db: Kysely<Database>,
    workspaceId: string,
    opts: { before?: string; limit: number; action?: string },
  ): Promise<Row[]> {
    const scoped = () => {
      let q = db.selectFrom('audit_logs').where('audit_logs.workspace_id', '=', workspaceId);
      if (opts.before) q = q.where('audit_logs.id', '<', opts.before);
      if (opts.action) q = q.where('audit_logs.action', '=', opts.action);
      return q;
    };
    const counted = await scoped()
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirst();
    const total = Number(counted?.n ?? 0);
    const rows = await scoped()
      .selectAll()
      .orderBy('audit_logs.id')
      .limit(opts.limit)
      .offset(Math.max(0, total - opts.limit))
      .execute();
    return rows.reverse();
  },
};
