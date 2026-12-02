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
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(data, ascii('RIFF')) && startsWith(data, ascii('WEBP'), 8)) return 'image/webp';
  if (startsWith(data, ascii('%PDF-'))) return 'application/pdf';
  return null;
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

  /** Deletes files of `workspaceId` by id; returns the bytes removed. */
  async delete(workspaceId: string, fileIds: readonly mongoose.Types.ObjectId[]): Promise<number> {
    if (fileIds.length === 0) return 0;
    const docs = await this.files()
      .find({ _id: { $in: [...fileIds] }, 'metadata.workspaceId': workspaceId })
      .project<{ _id: mongoose.Types.ObjectId; length: number }>({ _id: 1, length: 1 })
      .toArray();
    let bytes = 0;
    for (const d of docs) {
      await this.bucket().delete(d._id);
      bytes += d.length;
    }
    return bytes;
  }

  /** Every file of a workspace (workspace purge); returns how many. */
  async deleteWorkspace(workspaceId: string): Promise<number> {
    const docs = await this.files()
      .find({ 'metadata.workspaceId': workspaceId })
      .project<{ _id: mongoose.Types.ObjectId }>({ _id: 1 })
      .toArray();
    for (const d of docs) await this.bucket().delete(d._id);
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
   * Files whose message never committed (a crash between the upload and the transaction, or a
   * transaction that failed after it): uploaded between `uploadedAfter` and `uploadedBefore` and
   * not referenced by their message. The daily sweep passes a two-day window ending an hour ago, so
   * every file is checked about twice and in-flight uploads never are.
   */
  async orphans(
    uploadedAfter: Date,
    uploadedBefore: Date,
    limit = 1_000,
  ): Promise<{ workspaceId: string; id: mongoose.Types.ObjectId; length: number }[]> {
    const candidates = await this.files()
      .find({ uploadDate: { $gte: uploadedAfter, $lt: uploadedBefore } })
      .project<FileDoc>({ _id: 1, length: 1, uploadDate: 1, metadata: 1 })
      .limit(limit)
      .toArray();
    const out: { workspaceId: string; id: mongoose.Types.ObjectId; length: number }[] = [];
    const messages = this.db().collection('messages');
    for (const doc of candidates) {
      const m = doc.metadata;
      if (!m?.workspaceId) continue;
      const alive =
        m.messageId !== undefined && mongoose.isValidObjectId(m.messageId)
          ? await messages.countDocuments(
              {
                workspaceId: m.workspaceId,
                _id: new mongoose.Types.ObjectId(m.messageId),
                'attachments.fileId': doc._id,
              },
              { limit: 1 },
            )
          : 0;
      if (alive === 0) out.push({ workspaceId: m.workspaceId, id: doc._id, length: doc.length });
    }
    return out;
  }
}

export function sha256Of(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
