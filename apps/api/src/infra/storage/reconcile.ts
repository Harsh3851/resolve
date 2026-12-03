import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import { AttachmentStore } from './attachment-store.js';
import { CHARGED_COLLECTIONS, type StorageQuota } from './storage-quota.js';

/**
 * Recounts the real BSON bytes of every charged collection per workspace and writes the totals
 * to the ledger (release security RS-H2). Inserts are charged when they happen; deletes, TTL
 * expiry, merges and rolled-back transactions are only seen here, so the ledger drifts upward at
 * worst (the safe direction) until the next run. Raw driver access stays in infra (ADR-0007).
 *
 * A write that lands between the aggregation and the `$set` can be lost from the ledger until the
 * next run; that window is seconds a day and only ever errs by one document. The owner aggregates
 * (`storage_owner_usage`) are rewritten from the same per-workspace totals.
 */
export async function reconcileStorage(
  connection: Connection,
  quota: StorageQuota,
  logger?: Logger,
): Promise<{ workspaces: number; bytes: number }> {
  const db = connection.db;
  if (!db) throw new Error('mongo not connected');
  const totals = new Map<string, number>();
  const existing = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name),
  );
  for (const name of CHARGED_COLLECTIONS) {
    if (!existing.has(name)) continue;
    const rows = await db
      .collection(name)
      .aggregate<{ _id: unknown; bytes: number }>(
        [
          { $match: { workspaceId: { $type: 'string' } } },
          { $group: { _id: '$workspaceId', bytes: { $sum: { $bsonSize: '$$ROOT' } } } },
        ],
        { allowDiskUse: false },
      )
      .toArray();
    for (const r of rows) {
      if (typeof r._id !== 'string') continue;
      totals.set(r._id, (totals.get(r._id) ?? 0) + r.bytes);
    }
  }
  // Attachment content (GridFS, ADR-0022) is charged by file length, not BSON size; the same
  // totals rewrite the attachment budget ledger.
  const store = new AttachmentStore(connection);
  const fileBytes = await store.bytesPerWorkspace();
  for (const [ws, b] of fileBytes) totals.set(ws, (totals.get(ws) ?? 0) + b);
  await store.reconcileBudgets(fileBytes);
  const at = new Date();
  for (const id of await quota.ledgerIds()) if (!totals.has(id)) totals.set(id, 0);
  let bytes = 0;
  // Owner aggregates are recounted from the same totals, each workspace charged to its current
  // accountable owner (fresh lookup), so an ownership change or a purge is corrected here too.
  const owners = new Map<string, number>();
  for (const [workspaceId, b] of totals) {
    bytes += b;
    quota.forgetTier(workspaceId);
    // A soft-deleted workspace resolves to the account recorded on its ledger (charged until
    // purge, review M3), so this lookup comes before the ledger is rewritten.
    const owner = await quota.ownerOf(workspaceId);
    await quota.setUsage(workspaceId, b, at, owner);
    if (owner) owners.set(owner, (owners.get(owner) ?? 0) + b);
  }
  // An account that owns nothing any more (deleted, or its workspaces purged) loses its entry.
  for (const id of await quota.ownerLedgerIds()) if (!owners.has(id)) await quota.dropOwner(id);
  for (const [owner, b] of owners) await quota.setOwnerUsage(owner, b, at);
  logger?.info(
    { workspaces: totals.size, owners: owners.size, bytes },
    'storage ledger reconciled',
  );
  return { workspaces: totals.size, bytes };
}
