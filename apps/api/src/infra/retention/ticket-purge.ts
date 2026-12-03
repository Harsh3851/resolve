import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import { ATTACHMENT_BUCKET, AttachmentStore } from '../storage/attachment-store.js';
import { CHARGED_COLLECTIONS, storageQuotaFor } from '../storage/storage-quota.js';

/*
 * Hard purge of ONE ticket (per-ticket delete, T4): the ticket and everything tied to it, so an
 * erasure request leaves nothing behind. Raw driver access stays in infra (ADR-0007), like the
 * workspace purge next door. The steps are idempotent and the ticket document goes last, so a
 * purge interrupted half-way is finished by the next run (the ticket is still in the trash).
 *
 *   removed     messages and notes, AI triage/drafts/actions/call logs, demo mail copies, webhook
 *               delivery copies that quote the ticket (their body contains its id), realtime
 *               replay events about it, pending jobs about it, released quarantine copies of its
 *               mail, attachment content (GridFS, ADR-0022; by the messages still on the ticket,
 *               so files of a conversation merged elsewhere stay with it), and any other tenant
 *               collection with a `ticketId` field (discovered at run time, so a new AI
 *               collection is covered)
 *   unlinked    inbound receipts (kept for Message-ID dedupe, ticket id cleared), widget visitors
 *               (their conversation pointer is cleared), other tickets' merge cue
 *   customer    deleted when no other ticket refers to it, else its ticket count drops by one
 *   kept        the audit log (append-only; ids only) and analytics rollups (aggregates only);
 *               `ai_cache` holds prompt hashes and expires within 7 days
 *
 * Attachment content goes before the messages that list it, so an interrupted purge never strands
 * files without a message pointing at them. The storage ledger gets the purged bytes back only from
 * the run that removes the ticket document itself, so concurrent or resumed runs release once (a
 * resumed run under-releases what an interrupted one removed; reconciliation corrects that).
 */

type ObjectId = mongoose.Types.ObjectId;

export interface TicketPurgeResult {
  /** False when the ticket was not found (already purged). */
  purged: boolean;
  /** Documents removed per collection (diagnostics and tests). */
  removed: Record<string, number>;
  /** Bytes given back to the workspace's storage ledger. */
  releasedBytes: number;
}

/** Collections whose `ticketId` is handled explicitly (unlinked, or deleted with a byte count). */
const EXPLICIT = new Set([
  'tickets',
  'messages',
  'ai_triage',
  'ai_drafts',
  'agent_actions',
  'ai_calls',
  'ai_chat_turns',
  'demo_mail',
  'webhook_deliveries',
  'events',
  'jobs',
  'inbound_receipts',
  'inbound_quarantine',
  'widget_visitors',
  'customers',
]);

/**
 * Collections known to hold no ticket references (knowledge base, settings, counters, caches):
 * the run-time discovery below skips them, so it only scans collections added later.
 */
const NO_TICKET_REFS = new Set([
  'kb_chunks',
  'kb_documents',
  'kb_document_versions',
  'kb_collections',
  'kb_state',
  'kb_platform_usage',
  'analytics_days',
  'analytics_settings',
  'saved_views',
  'widget_configs',
  'ai_cache',
  'ai_verified_documents',
  'quota_counters',
  'attachment_usage',
  'counters',
  'system_events',
  'storage_usage',
  'edge_usage',
  'mail_pauses',
  'imap_checkpoints',
  'inbound_webhook_tokens',
  'demo_sessions',
  'demo_fixture_vectors',
]);

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Removes the ticket `ticketId` of `workspaceId` and everything tied to it. The caller decides
 * whether it may be purged (in the trash, confirmation, retention window); this function only
 * refuses a ticket that is not in the trash, so it can never erase a live conversation.
 */
export async function purgeTicketData(
  connection: Connection,
  workspaceId: string,
  ticketId: string,
  logger?: Logger,
): Promise<TicketPurgeResult> {
  const db = connection.db;
  if (!db) throw new Error('mongo not connected');
  const id: ObjectId = new mongoose.Types.ObjectId(ticketId);
  const removed: Record<string, number> = {};
  const ticket = await db
    .collection('tickets')
    .findOne({ workspaceId, _id: id, deletedAt: { $type: 'date' } });
  if (!ticket) return { purged: false, removed, releasedBytes: 0 };

  const existing = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name),
  );
  const has = (name: string) => existing.has(name);
  let releasedBytes = 0;

  /** Deletes the documents matching `filter`, counting their bytes when the collection is charged. */
  const remove = async (collection: string, filter: Record<string, unknown>): Promise<void> => {
    if (!has(collection)) return;
    const scoped = { workspaceId, ...filter };
    if (CHARGED_COLLECTIONS.has(collection)) {
      const [row] = await db
        .collection(collection)
        .aggregate<{ bytes: number }>([
          { $match: scoped },
          { $group: { _id: null, bytes: { $sum: { $bsonSize: '$$ROOT' } } } },
        ])
        .toArray();
      releasedBytes += row?.bytes ?? 0;
    }
    const r = await db.collection(collection).deleteMany(scoped);
    if (r.deletedCount > 0) removed[collection] = (removed[collection] ?? 0) + r.deletedCount;
  };

  const idString = ticketId;
  const messageIds = has('messages')
    ? (
        await db
          .collection('messages')
          .find({ workspaceId, ticketId: id }, { projection: { _id: 1 } })
          .toArray()
      ).map((m) => String(m._id))
    : [];
  const actionIds = has('agent_actions')
    ? (
        await db
          .collection('agent_actions')
          .find({ workspaceId, ticketId: id }, { projection: { _id: 1 } })
          .toArray()
      ).map((a) => String(a._id))
    : [];
  // Delivery copies quote the ticket id in their JSON body. `ticket.deleted` deliveries carry
  // ids only (no content) and are left to their 30-day TTL so the receiver still learns of it.
  const deliveryFilter = {
    body: { $regex: escapeRegex(idString) },
    eventType: { $ne: 'ticket.deleted' },
  };
  const deliveryIds = has('webhook_deliveries')
    ? (
        await db
          .collection('webhook_deliveries')
          .find({ workspaceId, ...deliveryFilter }, { projection: { _id: 1 } })
          .toArray()
      ).map((d) => String(d._id))
    : [];

  // Jobs first, so nothing re-creates data while the rest is removed. A running job finishes
  // against missing documents (handlers treat that as "nothing to do").
  if (has('jobs')) {
    const r = await db.collection('jobs').deleteMany({
      workspaceId,
      status: { $ne: 'running' },
      $or: [
        { 'payload.ticketId': idString },
        { 'payload.messageId': { $in: messageIds } },
        { 'payload.actionId': { $in: actionIds } },
        { 'payload.deliveryId': { $in: deliveryIds } },
      ],
    });
    removed['jobs'] = r.deletedCount;
  }

  // Files before the messages that list them (an interrupted purge leaves no unlisted files).
  const files = await new AttachmentStore(connection).purgeTicket(
    workspaceId,
    idString,
    messageIds,
  );
  releasedBytes += files.bytes;
  if (files.files > 0) removed[`${ATTACHMENT_BUCKET}.files`] = files.files;

  await remove('messages', { ticketId: id });
  await remove('ai_triage', { ticketId: id });
  await remove('ai_drafts', { ticketId: id });
  await remove('agent_actions', { ticketId: id });
  await remove('ai_calls', { ticketId: id });
  // AI-first chat turn log (ADR-0019): metadata of each AI decision on the conversation.
  await remove('ai_chat_turns', { ticketId: id });
  await remove('demo_mail', { ticketId: idString });
  await remove('webhook_deliveries', deliveryFilter);
  await remove('events', {
    $or: [
      { 'data.ticketId': idString },
      { 'data.ticket.id': idString },
      { 'data.targetId': idString },
      { 'data.sourceIds': idString },
    ],
  });

  // Any other tenant collection that refers to tickets by `ticketId` (ObjectId or string).
  for (const name of existing) {
    if (
      EXPLICIT.has(name) ||
      NO_TICKET_REFS.has(name) ||
      name.startsWith('system.') ||
      name.startsWith(`${ATTACHMENT_BUCKET}.`)
    ) {
      continue;
    }
    await remove(name, { ticketId: { $in: [id, idString] } });
  }

  if (has('inbound_receipts')) {
    await db
      .collection('inbound_receipts')
      .updateMany({ workspaceId, ticketId: id }, { $set: { ticketId: null } });
  }
  if (has('inbound_quarantine')) {
    const r = await db
      .collection('inbound_quarantine')
      .deleteMany({ routedWorkspaceId: workspaceId, releasedTicketId: idString });
    removed['inbound_quarantine'] = r.deletedCount;
  }
  if (has('widget_visitors')) {
    await db
      .collection('widget_visitors')
      .updateMany({ workspaceId, ticketId: idString }, { $set: { ticketId: null } });
    await db
      .collection('widget_visitors')
      .updateMany(
        { workspaceId, detachedTicketId: idString },
        { $set: { detachedTicketId: null } },
      );
  }
  await db
    .collection('tickets')
    .updateMany(
      { workspaceId, possibleDuplicateOfId: id },
      { $set: { possibleDuplicateOfId: null } },
    );

  // The customer record goes with its last ticket (the trash included).
  const customerId = (ticket['customer'] as { id?: unknown } | undefined)?.id;
  if (customerId instanceof mongoose.Types.ObjectId && has('customers')) {
    const others = await db
      .collection('tickets')
      .countDocuments({ workspaceId, 'customer.id': customerId, _id: { $ne: id } }, { limit: 1 });
    if (others === 0) await remove('customers', { _id: customerId });
    else {
      await db
        .collection('customers')
        .updateOne(
          { workspaceId, _id: customerId, ticketCount: { $gt: 0 } },
          { $inc: { ticketCount: -1 } },
        );
    }
  }

  // The ticket document last; only the run that removes it gives the bytes back.
  const ticketFilter = { workspaceId, _id: id, deletedAt: { $type: 'date' } };
  const [own] = await db
    .collection('tickets')
    .aggregate<{ bytes: number }>([
      { $match: ticketFilter },
      { $project: { _id: 0, bytes: { $bsonSize: '$$ROOT' } } },
    ])
    .toArray();
  const gone = await db.collection('tickets').deleteOne(ticketFilter);
  if (gone.deletedCount === 0) {
    logger?.info({ workspaceId, ticketId }, 'ticket purge finished by another run');
    return { purged: false, removed, releasedBytes: 0 };
  }
  removed['tickets'] = (removed['tickets'] ?? 0) + 1;
  releasedBytes += own?.bytes ?? 0;
  if (releasedBytes > 0) {
    await storageQuotaFor(connection)?.release(workspaceId, releasedBytes, 'ticket_purge');
  }
  logger?.info({ workspaceId, ticketId, removed, releasedBytes }, 'ticket purged');
  return { purged: true, removed, releasedBytes };
}

/** Deleted tickets of every workspace whose restore window ended before `deletedBefore`. */
export async function ticketsDueForPurge(
  connection: Connection,
  deletedBefore: Date,
  limit: number,
): Promise<{ workspaceId: string; ticketId: string; number: number }[]> {
  const db = connection.db;
  if (!db) throw new Error('mongo not connected');
  const rows = await db
    .collection('tickets')
    .find(
      { deletedAt: { $type: 'date', $lt: deletedBefore } },
      { projection: { workspaceId: 1, number: 1 } },
    )
    .sort({ deletedAt: 1 })
    .limit(limit)
    .toArray();
  return rows.map((r) => ({
    workspaceId: String(r['workspaceId']),
    ticketId: String(r._id),
    number: Number(r['number']),
  }));
}
