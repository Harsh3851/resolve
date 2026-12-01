import type { MysqlDb } from '../mysql/db.js';
import { AUDIT_RETENTION_REASON } from '../mysql/append-only.js';
import { runAsSystem } from '../tenancy/context.js';

/**
 * Deletes audit log entries created before `cutoff`, in batches (release security RS-M3: 400-day
 * retention). The audit log is append-only for the API (AppendOnlyPlugin, and in production the
 * API user has no DELETE on it, RS-M4): this runs only from `npm run db:migrate -- retention`
 * with the migration user, under the one system-scope reason the plugin accepts.
 */
export async function pruneAuditLog(db: MysqlDb, cutoff: Date, batch = 5_000): Promise<number> {
  return runAsSystem(AUDIT_RETENTION_REASON, async () => {
    let total = 0;
    for (;;) {
      const r = await db
        .deleteFrom('audit_logs')
        .where('audit_logs.created_at', '<', cutoff)
        .limit(batch)
        .executeTakeFirst();
      const n = Number(r.numDeletedRows);
      total += n;
      if (n < batch) return total;
    }
  });
}
