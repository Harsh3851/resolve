import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { MysqlDb } from '../mysql/db.js';
import { AttachmentStore } from '../storage/attachment-store.js';
import { TABLE_SCOPES } from '../mysql/tenant-guard.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../tenancy/context.js';

/*
 * Hard purge of a workspace (release security RS-M3): every MongoDB document that carries its
 * `workspaceId` (tickets, messages, customers, AI drafts/triage/calls/cache, KB, events, webhook
 * deliveries, widget visitors, jobs, analytics), its attachment files (GridFS, ADR-0022),
 * quarantined mail routed to it, its storage
 * ledger, and every MySQL tenant row, then the workspace row itself. The audit log is kept: it is
 * append-only by design (production grants) and ages out with the 400-day retention run by the
 * migration user (`npm run db:migrate -- retention`). Collections are discovered at run time, so a
 * new tenant collection is purged without a code change. Raw driver access stays in infra.
 */

/** MySQL tenant tables to delete from (the workspace row last; the audit log never). */
const TENANT_TABLES = Object.entries(TABLE_SCOPES)
  .filter(([table, scope]) => scope !== 'global' && table !== 'workspaces')
  .filter(([table]) => table !== 'audit_logs')
  .map(([table, scope]) => ({ table, column: (scope as { tenant: string }).tenant }));

export interface PurgeResult {
  mongoDocuments: number;
  mysqlTables: number;
}

export async function purgeWorkspace(
  connection: Connection,
  db: MysqlDb,
  workspaceId: string,
  logger?: Logger,
  opts: {
    /**
     * Drops the storage ledger and gives its bytes back to the account charged for them
     * (StorageQuota.forget, review M2); without accounting the ledger row is just deleted.
     */
    forgetStorage?: (workspaceId: string) => Promise<void>;
  } = {},
): Promise<PurgeResult> {
  const mongo = connection.db;
  if (!mongo) throw new Error('mongo not connected');
  // Attachment content first (GridFS files are keyed by metadata.workspaceId; their chunks by
  // file id), so a purge interrupted later never leaves unreachable chunks behind (ADR-0022).
  let mongoDocuments = await new AttachmentStore(connection).deleteWorkspace(workspaceId);
  const collections = await mongo.listCollections({}, { nameOnly: true }).toArray();
  for (const { name } of collections) {
    if (name.startsWith('system.')) continue;
    const r = await mongo.collection(name).deleteMany({ workspaceId });
    mongoDocuments += r.deletedCount;
  }
  mongoDocuments += (
    await mongo.collection('inbound_quarantine').deleteMany({ routedWorkspaceId: workspaceId })
  ).deletedCount;
  if (opts.forgetStorage) await opts.forgetStorage(workspaceId);
  else await mongo.collection('storage_usage').deleteOne({ _id: workspaceId as never });

  // Explicit deletes instead of ON DELETE CASCADE: TiDB may run with foreign keys unenforced.
  await db.transaction().execute(async (trx) => {
    await runInTenant({ workspaceId: toWorkspaceId(workspaceId) }, async () => {
      for (const { table, column } of TENANT_TABLES) {
        await trx
          .deleteFrom(table as 'memberships')
          .where(`${table}.${column}` as 'memberships.workspace_id', '=', workspaceId)
          .execute();
      }
      await trx
        .updateTable('users')
        .set({ last_workspace_id: null })
        .where('users.last_workspace_id', '=', workspaceId)
        .execute();
      await trx.deleteFrom('workspaces').where('workspaces.id', '=', workspaceId).execute();
    });
  });
  logger?.info({ workspaceId, mongoDocuments }, 'workspace purged');
  return { mongoDocuments, mysqlTables: TENANT_TABLES.length + 1 };
}

/** Soft-deleted workspaces whose grace period has ended (oldest first). */
export function workspacesDueForPurge(
  db: MysqlDb,
  deletedBefore: Date,
  limit: number,
): Promise<string[]> {
  return runAsSystem('retention: soft-deleted workspaces past their grace period', async () => {
    const rows = await db
      .selectFrom('workspaces')
      .select('workspaces.id')
      .where('workspaces.deleted_at', 'is not', null)
      .where('workspaces.deleted_at', '<', deletedBefore)
      .orderBy('workspaces.deleted_at')
      .limit(limit)
      .execute();
    return rows.map((r) => r.id);
  });
}
