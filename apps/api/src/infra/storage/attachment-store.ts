import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ATTACHMENT_LIMITS, type AttachmentContentType } from '@resolve/shared';
import type { Connection } from 'mongoose';
import mongoose from 'mongoose';

/*
 * Attachment content in MongoDB GridFS (ADR-0022). Only small files of four allowlisted types are
 * kept, and the type is decided here from the bytes themselves (magic numbers), never from the
 * declared Content-Type or the file name. GridFS is driven through the raw driver, so this file
 * lives in infra and every lookup carries the workspace id (tenancy, ADR-0007): files are found by
 * `(metadata.workspaceId, _id)`, never by id alone.
 */

/** GridFS bucket: `attachments.files` and `attachments.chunks`. */
export const ATTACHMENT_BUCKET = 'attachments';

/**
 * Per-workspace ledger of stored file bytes (`_id` = workspace id): the attachment budget, a
 * share of the workspace's storage kept apart from messages and tickets (H1). Taken with an atomic
 * conditional increment before a file is written; given back by every delete in this file and
 * recounted by the storage reconciliation.
 */
export const ATTACHMENT_USAGE = 'attachment_usage';

interface UsageDoc {
  _id: string;
  workspaceId: string;
  bytes: number;
  updatedAt: Date;
}

const isDuplicate = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;

export const ATTACHMENT_TYPES = ATTACHMENT_LIMITS.types;
export type AttachmentType = AttachmentContentType;

/** Raster images that may be previewed inline (through a blob: URL, never in the app origin). */
export const RASTER_TYPES: ReadonlySet<AttachmentType> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

const startsWith = (buf: Uint8Array, bytes: readonly number[], offset = 0): boolean =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

const ascii = (s: string): number[] => Array.from(Buffer.from(s, 'latin1'));

/**
 * The real type of `data` from its leading bytes, or null when it is none of the allowed types.
 * An HTML page named `photo.png` is null; a PDF with scripts is still `application/pdf` (it is only
 * ever served as a sandboxed download).
 */
export function sniffAttachmentType(data: Uint8Array): AttachmentType | null {
  const raster = rasterType(data);
  if (raster) return looksLikeMarkup(data) ? null : raster;
  if (startsWith(data, ascii('%PDF-'))) return 'application/pdf';
  return null;
}

function rasterType(data: Uint8Array): AttachmentType | null {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(data, ascii('RIFF')) && startsWith(data, ascii('WEBP'), 8)) return 'image/webp';
  return null;
}

/**
 * A page behind image magic bytes (a polyglot such as PNG signature + `<html><script>`): markup
 * in the first KiB. Real images do not carry it there; it is refused even though every download is
 * already sandboxed and saved under an image extension. (PDFs may legitimately contain anything.)
 */
const MARKUP = /<(?:!doctype|html|head|body|script|svg|iframe|object|embed|meta)\b/i;
function looksLikeMarkup(data: Uint8Array): boolean {
  return MARKUP.test(
    Buffer.from(data.buffer, data.byteOffset, Math.min(1024, data.byteLength)).toString('latin1'),
  );
}

export interface StoredFileMeta {
  workspaceId: string;
  ticketId: string;
  messageId: string;
  /** Verified (sniffed) type. */
  contentType: AttachmentType;
  /** Original file name (display and download name only). */
  name: string;
  sha256: string;
}

export interface StoredFile {
  id: mongoose.Types.ObjectId;
  length: number;
  meta: StoredFileMeta;
}

interface FileDoc {
  _id: mongoose.Types.ObjectId;
  length: number;
  uploadDate: Date;
  metadata?: Partial<StoredFileMeta>;
}

const toStored = (doc: FileDoc): StoredFile | null => {
  const m = doc.metadata;
  if (
    !m?.workspaceId ||
    !m.ticketId ||
    !m.messageId ||
    !m.contentType ||
    !(ATTACHMENT_TYPES as readonly string[]).includes(m.contentType)
  ) {
    return null;
  }
  return {
    id: doc._id,
    length: doc.length,
    meta: {
      workspaceId: m.workspaceId,
      ticketId: m.ticketId,
      messageId: m.messageId,
      contentType: m.contentType,
      name: m.name ?? 'attachment',
      sha256: m.sha256 ?? '',
    },
  };
};

export class AttachmentStore {
  constructor(private readonly connection: Connection) {}

  private db() {
    const db = this.connection.db;
    if (!db) throw new Error('mongo not connected');
    return db;
  }

  private bucket() {
    return new mongoose.mongo.GridFSBucket(this.db(), { bucketName: ATTACHMENT_BUCKET });
  }

  private files() {
    return this.db().collection<FileDoc>(`${ATTACHMENT_BUCKET}.files`);
  }

  private usage() {
    return this.db().collection<UsageDoc>(ATTACHMENT_USAGE);
  }

  /**
   * Takes `bytes` of the workspace's attachment budget (`limit`), or answers false when they do
   * not fit. Atomic: `bytes <= limit - n` is part of the filter, so concurrent uploads can never
   * pass the budget together (a full ledger makes the upsert collide on `_id`; two first writers
   * colliding the same way retry once as a plain conditional update).
   */
  async takeBudget(workspaceId: string, bytes: number, limit: number): Promise<boolean> {
    if (!(bytes > 0)) return true;
    if (bytes > limit) return false;
    const filter = { _id: workspaceId, bytes: { $lte: limit - bytes } };
    const update = { $inc: { bytes }, $set: { workspaceId, updatedAt: new Date() } };
    try {
      await this.usage().updateOne(filter, update, { upsert: true });
      return true;
    } catch (err) {
      if (!isDuplicate(err)) throw err;
      const r = await this.usage().updateOne(filter, update);
      return r.modifiedCount === 1;
    }
  }

  /** Gives budget back (a file was deleted or never written). Never below zero. */
  async releaseBudget(workspaceId: string, bytes: number): Promise<void> {
    if (!(bytes > 0)) return;
    await this.usage().updateOne({ _id: workspaceId }, [
      {
        $set: {
          bytes: { $max: [0, { $subtract: [{ $ifNull: ['$bytes', 0] }, bytes] }] },
          updatedAt: '$$NOW',
        },
      },
    ]);
  }

  /** Bytes of the workspace's attachment budget in use. */
  async budgetUsed(workspaceId: string): Promise<number> {
    return (await this.usage().findOne({ _id: workspaceId }))?.bytes ?? 0;
  }

  /** Rewrites every ledger entry from recounted totals (storage reconciliation). */
  async reconcileBudgets(totals: ReadonlyMap<string, number>): Promise<void> {
    const at = new Date();
    for (const [workspaceId, bytes] of totals) {
      await this.usage().updateOne(
        { _id: workspaceId },
        { $set: { workspaceId, bytes, updatedAt: at } },
        { upsert: true },
      );
    }
    await this.usage().updateMany(
      { _id: { $nin: [...totals.keys()] } },
      { $set: { bytes: 0, updatedAt: at } },
    );
  }

  /** Lookup index (workspace first, like every tenant index). GridFS creates its own on first write. */
  async ensureIndexes(): Promise<void> {
    await this.files().createIndex({ 'metadata.workspaceId': 1, 'metadata.messageId': 1 });
    await this.files().createIndex({ 'metadata.workspaceId': 1, 'metadata.ticketId': 1 });
    // The daily orphan sweep scans a two-day upload window (system query, not tenant data).
    await this.files().createIndex({ uploadDate: 1 });
  }

  /** Writes one file; returns its id. */
  async put(meta: StoredFileMeta, data: Buffer): Promise<mongoose.Types.ObjectId> {
    const upload = this.bucket().openUploadStream(meta.name, { metadata: meta });
    await pipeline(Readable.from([data]), upload);
    // The driver's ObjectId and Mongoose's are distinct classes; hand back Mongoose's.
    return new mongoose.Types.ObjectId(upload.id.toHexString());
  }

  /** A file of `workspaceId` (null when unknown, malformed or another workspace's). */
  async find(workspaceId: string, fileId: string): Promise<StoredFile | null> {
    if (!mongoose.isValidObjectId(fileId)) return null;
    const doc = await this.files().findOne({
      _id: new mongoose.Types.ObjectId(fileId),
      'metadata.workspaceId': workspaceId,
    });
    return doc ? toStored(doc) : null;
  }

  /** Streams a file found through `find` (the caller has checked tenancy). */
  open(file: StoredFile): NodeJS.ReadableStream {
    return this.bucket().openDownloadStream(file.id);
  }

  /** Deletes files of `workspaceId` by id; returns the bytes removed (budget given back). */
  async delete(workspaceId: string, fileIds: readonly mongoose.Types.ObjectId[]): Promise<number> {
    if (fileIds.length === 0) return 0;
    const docs = await this.files()
      .find({ _id: { $in: [...fileIds] }, 'metadata.workspaceId': workspaceId })
      .project<{ _id: mongoose.Types.ObjectId; length: number }>({ _id: 1, length: 1 })
      .toArray();
    let bytes = 0;
    for (const d of docs) if (await this.deleteOne(d._id)) bytes += d.length;
    await this.releaseBudget(workspaceId, bytes);
    return bytes;
  }

  /** Every file of a workspace (workspace purge); returns how many. */
  async deleteWorkspace(workspaceId: string): Promise<number> {
    const docs = await this.files()
      .find({ 'metadata.workspaceId': workspaceId })
      .project<{ _id: mongoose.Types.ObjectId }>({ _id: 1 })
      .toArray();
    for (const d of docs) await this.deleteOne(d._id);
    await this.usage().deleteOne({ _id: workspaceId });
    return docs.length;
  }

  /** Stored bytes per workspace (storage reconciliation). */
  async bytesPerWorkspace(): Promise<Map<string, number>> {
    const rows = await this.files()
      .aggregate<{ _id: unknown; bytes: number }>([
        { $match: { 'metadata.workspaceId': { $type: 'string' } } },
        { $group: { _id: '$metadata.workspaceId', bytes: { $sum: '$length' } } },
      ])
      .toArray();
    const out = new Map<string, number>();
    for (const r of rows) if (typeof r._id === 'string') out.set(r._id, r.bytes);
    return out;
  }

  /**
   * Points the files of merged tickets at the ticket they were merged into (same transaction as
   * the message move), so the files follow their messages and a purge of a merged source ticket
   * can never find them by ticket.
   */
  async retarget(
    workspaceId: string,
    fromTicketIds: readonly string[],
    toTicketId: string,
    session?: mongoose.mongo.ClientSession,
  ): Promise<number> {
    if (fromTicketIds.length === 0) return 0;
    const r = await this.files().updateMany(
      { 'metadata.workspaceId': workspaceId, 'metadata.ticketId': { $in: [...fromTicketIds] } },
      { $set: { 'metadata.ticketId': toTicketId } },
      session ? { session } : {},
    );
    return r.modifiedCount;
  }

  /**
   * Deletes the files of one ticket being purged; returns their bytes. Files go by the messages
   * still on that ticket. A file recorded under the ticket whose message now lives on another
   * ticket (merged before files followed their messages) is re-pointed there and kept; one whose
   * message does not exist at all (never committed) is deleted.
   */
  async purgeTicket(
    workspaceId: string,
    ticketId: string,
    messageIds: readonly string[],
  ): Promise<{ files: number; bytes: number }> {
    const onTicket = new Set(messageIds);
    const docs = await this.files()
      .find({
        'metadata.workspaceId': workspaceId,
        $or: [
          { 'metadata.messageId': { $in: [...messageIds] } },
          { 'metadata.ticketId': ticketId },
        ],
      })
      .project<FileDoc>({ _id: 1, length: 1, metadata: 1 })
      .toArray();
    const messages = this.db().collection('messages');
    const doomed: FileDoc[] = [];
    for (const d of docs) {
      const mid = d.metadata?.messageId;
      if (mid !== undefined && onTicket.has(mid)) {
        doomed.push(d);
        continue;
      }
      const owner =
        mid !== undefined && mongoose.isValidObjectId(mid)
          ? await messages.findOne(
              { workspaceId, _id: new mongoose.Types.ObjectId(mid) },
              { projection: { ticketId: 1 } },
            )
          : null;
      if (owner) {
        await this.files().updateOne(
          { _id: d._id, 'metadata.workspaceId': workspaceId },
          { $set: { 'metadata.ticketId': String(owner['ticketId']) } },
        );
      } else {
        doomed.push(d);
      }
    }
    let bytes = 0;
    let files = 0;
    for (const d of doomed) {
      if (!(await this.deleteOne(d._id))) continue;
      bytes += d.length;
      files++;
    }
    await this.releaseBudget(workspaceId, bytes);
    return { files, bytes };
  }

  /**
   * Deletes one file and its chunks; false when it was already gone (a racing purge removed it),
   * so its bytes are given back by exactly one caller.
   */
  private async deleteOne(id: mongoose.Types.ObjectId): Promise<boolean> {
    try {
      await this.bucket().delete(id);
      return true;
    } catch (err) {
      if (err instanceof mongoose.mongo.MongoRuntimeError && /not found/i.test(err.message)) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Files whose message never committed (a crash between the upload and the transaction, or a
   * transaction that failed after it): uploaded between `uploadedAfter` and `uploadedBefore` and
   * not referenced by their message. The daily sweep passes a two-day window ending an hour ago, so
   * every file is checked about twice and in-flight uploads never are. The window is read in pages
   * (oldest first, keyset on upload time and id), so every file in it is examined however many
   * there are.
   */
  async orphans(
    uploadedAfter: Date,
    uploadedBefore: Date,
    pageSize = 500,
  ): Promise<{ workspaceId: string; id: mongoose.Types.ObjectId; length: number }[]> {
    const out: { workspaceId: string; id: mongoose.Types.ObjectId; length: number }[] = [];
    const messages = this.db().collection('messages');
    let after: { uploadDate: Date; id: mongoose.Types.ObjectId } | null = null;
    for (;;) {
      const page: FileDoc[] = await this.files()
        .find({
          uploadDate: { $gte: uploadedAfter, $lt: uploadedBefore },
          ...(after
            ? {
                $or: [
                  { uploadDate: { $gt: after.uploadDate } },
                  { uploadDate: after.uploadDate, _id: { $gt: after.id } },
                ],
              }
            : {}),
        })
        .sort({ uploadDate: 1, _id: 1 })
        .project<FileDoc>({ _id: 1, length: 1, uploadDate: 1, metadata: 1 })
        .limit(pageSize)
        .toArray();
      // Which candidates are referenced by their message: one query per workspace in the page.
      const byWorkspace = new Map<string, FileDoc[]>();
      for (const doc of page) {
        const ws = doc.metadata?.workspaceId;
        if (!ws) continue;
        byWorkspace.set(ws, [...(byWorkspace.get(ws) ?? []), doc]);
      }
      for (const [workspaceId, docs] of byWorkspace) {
        const ids = docs
          .map((d) => d.metadata?.messageId)
          .filter((m): m is string => m !== undefined && mongoose.isValidObjectId(m))
          .map((m) => new mongoose.Types.ObjectId(m));
        const referenced = new Set<string>();
        if (ids.length > 0) {
          const rows = await messages
            .find(
              { workspaceId, _id: { $in: ids } },
              { projection: { _id: 1, 'attachments.fileId': 1 } },
            )
            .toArray();
          for (const r of rows) {
            const list = (r['attachments'] ?? []) as { fileId?: mongoose.Types.ObjectId | null }[];
            for (const a of list) {
              if (a.fileId) referenced.add(`${String(r._id)}:${a.fileId.toHexString()}`);
            }
          }
        }
        for (const d of docs) {
          if (!referenced.has(`${d.metadata?.messageId ?? ''}:${String(d._id)}`)) {
            out.push({ workspaceId, id: d._id, length: d.length });
          }
        }
      }
      const last = page.at(-1);
      if (!last || page.length < pageSize) break;
      after = { uploadDate: last.uploadDate, id: last._id };
    }
    return out;
  }
}

export function sha256Of(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
