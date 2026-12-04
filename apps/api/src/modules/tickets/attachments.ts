import {
  ATTACHMENT_LIMITS,
  attachmentFileName,
  safeFileName,
  type AttachmentNote,
} from '@resolve/shared';
import type mongoose from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import {
  type AttachmentStore,
  RASTER_TYPES,
  sha256Of,
  imageTooLarge,
  IMAGE_LIMITS,
  sniffAttachmentType,
  type StoredFile,
} from '../../infra/storage/attachment-store.js';
import {
  OwnerStorageQuotaError,
  PlatformStorageFullError,
  StorageQuotaError,
  type StorageQuota,
} from '../../infra/storage/storage-quota.js';
import type { AttachmentDoc } from '../../infra/mongo/models/ticketing.js';
import { maskPaymentCards } from '../../infra/privacy/card-mask.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';

/*
 * Attachment content (ADR-0022). Files arrive with a customer message (inbound mail, the chat
 * widget); the small ones of an allowlisted type, verified by their bytes, are written to GridFS
 * BEFORE the message transaction and charged to the workspace's attachment budget (a share of its
 * storage) and to the workspace and owner storage quotas, never into the reserve kept for text
 * writes, so anonymous senders cannot fill a workspace with files (H1). The message then records
 * each file with its id, or with the reason it was not kept. When the transaction does not commit,
 * the caller discards what was written (and the daily sweep catches a crash in between).
 */

type ObjectId = mongoose.Types.ObjectId;

/** One file offered with a message. `content` is absent when the transport dropped the bytes. */
export interface OfferedFile {
  name: string;
  size: number;
  contentType: string;
  sha256: string | null;
  content?: Uint8Array | undefined;
}

export interface StoredBatch {
  attachments: AttachmentDoc[];
  /** Written files (to discard when the message does not commit). */
  written: { id: ObjectId; length: number }[];
}

/** How refusals are reported: mail keeps metadata with a note; the widget answers with an error. */
export type StoreMode = 'lenient' | 'strict';

export interface AttachmentServiceDeps {
  store: AttachmentStore;
  /** The storage ledger (null when accounting is off: tests, tools). */
  quota: () => StorageQuota | null;
  logger: Logger;
}

const QUOTA_ERRORS = [StorageQuotaError, OwnerStorageQuotaError, PlatformStorageFullError];
/** A storage refusal (workspace, owner or platform): the write was not made. */
export const isQuotaError = (err: unknown): err is AppError =>
  QUOTA_ERRORS.some((E) => err instanceof E);

/** The workspace takes no more files for now (budget used up, core reserve reached, pressure). */
export const attachmentStorageFull = () =>
  AppError.withReason(
    413,
    'QUOTA_EXCEEDED',
    'ATTACHMENT_STORAGE_FULL',
    'This workspace is not accepting more files right now; send your message as text',
  );

const metadataOnly = (f: OfferedFile, note: AttachmentNote | null): AttachmentDoc => ({
  name: safeFileName(f.name),
  size: f.size,
  contentType: f.contentType,
  sha256: f.sha256,
  fileId: null,
  note,
});

export const unsupportedType = () =>
  AppError.withReason(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    'ATTACHMENT_TYPE_NOT_ALLOWED',
    'Only PNG, JPEG and WebP images and PDF files can be attached',
  );

/** An image over IMAGE_LIMITS (its header); kept as metadata with the `too_large` note. */
export const imageTooBig = () =>
  AppError.withReason(
    413,
    'PAYLOAD_TOO_LARGE',
    'ATTACHMENT_TOO_LARGE',
    `Images may be at most ${IMAGE_LIMITS.maxSide.toLocaleString('en-IN')} pixels on a side and ${String(IMAGE_LIMITS.maxPixels / 1_000_000)} megapixels`,
  );

export const tooLarge = () =>
  AppError.withReason(
    413,
    'PAYLOAD_TOO_LARGE',
    'ATTACHMENT_TOO_LARGE',
    `Files may be at most ${String(ATTACHMENT_LIMITS.maxBytes / (1024 * 1024))} MB`,
  );

export class AttachmentService {
  constructor(private readonly deps: AttachmentServiceDeps) {}

  get store(): AttachmentStore {
    return this.deps.store;
  }

  /**
   * Stores what may be stored of `files` for a message that is about to be written. Lenient
   * (mail): every file is kept as metadata, refused ones with a note. Strict (widget): the first
   * refusal discards what was written and throws (415 / 413 with a reason).
   */
  async storeAll(
    workspaceId: WorkspaceId,
    ticketId: ObjectId,
    messageId: ObjectId,
    files: readonly OfferedFile[],
    mode: StoreMode,
  ): Promise<StoredBatch> {
    const written: StoredBatch['written'] = [];
    const attachments: AttachmentDoc[] = [];
    const quota = this.deps.quota();
    const demo = quota ? (await quota.tier(workspaceId)) === 'demo' : false;
    try {
      for (const f of files) {
        attachments.push(
          await this.storeOne(workspaceId, ticketId, messageId, f, {
            mode,
            quota,
            demo,
            storedSoFar: written.length,
            written,
          }),
        );
      }
    } catch (err) {
      await this.discard(workspaceId, written);
      throw err;
    }
    return { attachments, written };
  }

  private async storeOne(
    workspaceId: WorkspaceId,
    ticketId: ObjectId,
    messageId: ObjectId,
    f: OfferedFile,
    ctx: {
      mode: StoreMode;
      quota: StorageQuota | null;
      demo: boolean;
      storedSoFar: number;
      written: StoredBatch['written'];
    },
  ): Promise<AttachmentDoc> {
    const strict = ctx.mode === 'strict';
    const refuse = (note: AttachmentNote, err: () => AppError): AttachmentDoc => {
      if (strict) throw err();
      return metadataOnly(f, note);
    };
    // The live demo stores no file content (its workspaces are throwaway and share 2 MB).
    if (ctx.demo) {
      return refuse('not_stored', () =>
        AppError.withReason(
          403,
          'FORBIDDEN',
          'DEMO_RESTRICTED',
          'Attachments are not available in the live demo',
        ),
      );
    }
    if (ctx.storedSoFar >= ATTACHMENT_LIMITS.maxPerMessage) {
      return refuse('too_many', () =>
        AppError.withReason(
          413,
          'PAYLOAD_TOO_LARGE',
          'ATTACHMENT_TOO_MANY',
          `At most ${String(ATTACHMENT_LIMITS.maxPerMessage)} files per message`,
        ),
      );
    }
    const content = f.content;
    if (
      f.size > ATTACHMENT_LIMITS.maxBytes ||
      (content && content.byteLength > ATTACHMENT_LIMITS.maxBytes)
    ) {
      return refuse('too_large', tooLarge);
    }
    if (!content || content.byteLength === 0) return refuse('not_stored', unsupportedType);
    const type = sniffAttachmentType(content);
    if (!type) return refuse('unsupported_type', unsupportedType);
    if (imageTooLarge(content, type)) return refuse('too_large', imageTooBig);
    const length = content.byteLength;
    if (ctx.quota && !(await this.reserveContent(workspaceId, length, ctx.quota))) {
      return refuse('quota_exceeded', attachmentStorageFull);
    }
    const sha256 = sha256Of(content);
    // Saved under an extension that matches the verified type (review M2). The message's copy of
    // the name is masked for card numbers when the message is stored (and flagged there); the
    // file's own copy is written now, so it is masked here.
    const name = attachmentFileName(f.name, type);
    let id: ObjectId;
    try {
      id = await this.deps.store.put(
        {
          workspaceId,
          ticketId: String(ticketId),
          messageId: String(messageId),
          contentType: type,
          name: maskPaymentCards(name).text,
          sha256,
        },
        Buffer.from(content.buffer, content.byteOffset, content.byteLength),
      );
    } catch (err) {
      if (ctx.quota) {
        await ctx.quota.release(workspaceId, length, 'attachment');
        await this.deps.store.releaseBudget(workspaceId, length);
      }
      if (strict) throw err;
      this.deps.logger.warn({ err, workspaceId }, 'attachment content not stored');
      return metadataOnly(f, 'not_stored');
    }
    ctx.written.push({ id, length });
    return { name, size: length, contentType: type, sha256, fileId: id, note: null };
  }

  /**
   * Charges a file: first the workspace's attachment budget (a share of its storage), then the
   * storage quotas as attachment bytes (never into the core reserve, nothing under platform
   * pressure). False when any of them refuses; nothing stays charged then.
   */
  private async reserveContent(
    workspaceId: WorkspaceId,
    length: number,
    quota: StorageQuota,
  ): Promise<boolean> {
    const { budget } = await quota.attachmentLimits(workspaceId);
    if (!(await this.deps.store.takeBudget(workspaceId, length, budget))) {
      this.deps.logger.info({ workspaceId, length, budget }, 'attachment budget reached');
      return false;
    }
    try {
      await quota.reserve(workspaceId, length, 'attachment', { attachment: true });
      return true;
    } catch (err) {
      await this.deps.store.releaseBudget(workspaceId, length);
      if (isQuotaError(err)) return false;
      throw err;
    }
  }

  /** Deletes files written for a message that did not commit, and gives their bytes back. */
  async discard(workspaceId: WorkspaceId, written: StoredBatch['written']): Promise<void> {
    if (written.length === 0) return;
    try {
      const bytes = await this.deps.store.delete(
        workspaceId,
        written.map((w) => w.id),
      );
      await this.deps.quota()?.release(workspaceId, bytes, 'attachment');
    } catch (err) {
      // The daily orphan sweep removes them later.
      this.deps.logger.warn({ err, workspaceId }, 'attachment discard failed');
    }
  }

  /**
   * A stored file of a message, for download. The caller has proven the ticket is live and the
   * message belongs to it, and passes the message's attachment list: the file must be listed on
   * that message AND carry the same workspace and message in its own metadata.
   */
  async forMessage(
    workspaceId: WorkspaceId,
    messageId: string,
    listed: readonly AttachmentDoc[],
    attachmentId: string,
  ): Promise<{ file: StoredFile; inline: boolean } | null> {
    const entry = listed.find((a) => a.fileId !== null && String(a.fileId) === attachmentId);
    if (!entry) return null;
    const file = await this.deps.store.find(workspaceId, attachmentId);
    if (file?.meta.messageId !== messageId) return null;
    return { file, inline: RASTER_TYPES.has(file.meta.contentType) };
  }

  /** Removes orphaned files (message never committed) and gives their bytes back. */
  async sweepOrphans(now: Date): Promise<number> {
    const hour = 3_600_000;
    const orphans = await this.deps.store.orphans(
      new Date(now.getTime() - 49 * hour),
      new Date(now.getTime() - hour),
    );
    const byWorkspace = new Map<string, ObjectId[]>();
    for (const o of orphans) {
      const list = byWorkspace.get(o.workspaceId) ?? [];
      list.push(o.id);
      byWorkspace.set(o.workspaceId, list);
    }
    for (const [ws, ids] of byWorkspace) {
      const bytes = await this.deps.store.delete(ws, ids);
      await this.deps.quota()?.release(ws, bytes, 'attachment_orphan');
    }
    return orphans.length;
  }
}
