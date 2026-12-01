import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import {
  hasPermission,
  KB_LIMITS,
  type CreateKbArticleRequest,
  type CreateKbCollectionRequest,
  type KbChunkListResponse,
  type KbCollection,
  type KbCollectionListResponse,
  type KbDocument,
  type KbDocumentListQuery,
  type KbDocumentListResponse,
  type KbDocumentQueuedResponse,
  type KbDocumentResponse,
  type KbDocumentSummary,
  type KbDocumentVersion,
  type KbDocumentVersionListResponse,
  type KbReindexResponse,
  type KbSourceType,
  type KbStatusResponse,
  type KbUploadFields,
  type UpdateKbCollectionRequest,
  type UpdateKbDocumentRequest,
} from '@resolve/shared';
import type { ClientSession } from 'mongoose';
import { AppError } from '../../http/errors.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import { actorOf, type AuditService } from '../audit/service.js';
import { actorUserId, type TenantContext } from '../context.js';
import type { EmbeddingProvider } from './embeddings/provider.js';
import type { KbDocumentAction, KbEventSink } from './events.js';
import { extractDocument, FileRejectedError, type UploadedFile } from './ingest/extract.js';
import { normaliseText } from './ingest/normalise.js';
import {
  MarkdownBusyError,
  markdownSanitiser,
  MarkdownTooComplexError,
  type SanitisedMarkdown,
} from './ingest/safe-markdown.js';
import { ingestJobKey, KB_INGEST_JOB, KB_INGEST_MAX_ATTEMPTS } from './ingest/pipeline.js';
import {
  bsonBytes,
  toObjectId,
  type FreedBytes,
  type KbCollectionDoc,
  type KbDocumentDoc,
  type KbRepository,
} from './repository.js';
import { kbJobsSystemRepository } from './system-repository.js';

/** Versions kept per document (older ones are pruned on edit). */
export const KB_VERSIONS_KEPT = 20;

export interface KbServiceDeps {
  repo: KbRepository;
  queue: JobQueue;
  audit: AuditService;
  events: KbEventSink;
  embeddings: EmbeddingProvider;
  maxChunksPerWorkspace: number;
  dailyEmbeddingQuota: number;
}

const iso = (d: Date) => d.toISOString();

export function contentHash(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

function toCollection(c: KbCollectionDoc, documentCount: number): KbCollection {
  return {
    id: String(c._id),
    name: c.name,
    description: c.description,
    documentCount,
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
  };
}

export function toSummary(d: Omit<KbDocumentDoc, 'body'>): KbDocumentSummary {
  return {
    id: String(d._id),
    kind: d.kind,
    title: d.title,
    sourceType: d.sourceType,
    status: d.status,
    visibility: d.visibility,
    collectionId: d.collectionId ? String(d.collectionId) : null,
    tags: d.tags,
    version: d.version,
    contentHash: d.contentHash,
    authorId: d.authorId,
    updatedBy: d.updatedBy,
    file: d.file,
    index: {
      state: d.index.state,
      indexedVersion: d.index.indexedVersion,
      chunkCount: d.index.chunkCount,
      embeddingModel: d.index.embeddingModel,
      error: d.index.error,
      attempts: d.index.attempts,
      progress: d.index.progress,
      updatedAt: iso(d.index.updatedAt),
    },
    createdAt: iso(d.createdAt),
    updatedAt: iso(d.updatedAt),
    publishedAt: d.publishedAt ? iso(d.publishedAt) : null,
  };
}

export function toDocument(d: KbDocumentDoc): KbDocument {
  return { ...toSummary(d), body: d.body, bodyHtml: d.bodyHtml };
}

function versionConflict(): AppError {
  return AppError.withReason(
    409,
    'CONFLICT',
    'VERSION_CONFLICT',
    'The document was changed by someone else; reload it and apply your edit again',
  );
}

export class KbService {
  private readonly repo: KbRepository;

  constructor(private readonly deps: KbServiceDeps) {
    this.repo = deps.repo;
  }

  /** Article markdown -> safe source + sanitised render (CommonMark AST, off the event loop). */
  private async sanitise(
    markdown: string,
    workspaceId: string,
    field = 'body.body',
  ): Promise<{ body: string; bodyHtml: string }> {
    let safe: SanitisedMarkdown;
    try {
      safe = await markdownSanitiser.sanitise(normaliseText(markdown), workspaceId);
    } catch (err) {
      if (err instanceof MarkdownBusyError) {
        throw new AppError(503, 'SERVICE_UNAVAILABLE', err.message);
      }
      if (err instanceof MarkdownTooComplexError) {
        throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: field, message: err.message },
        ]);
      }
      throw err;
    }
    return { body: safe.markdown, bodyHtml: safe.html };
  }

  /**
   * Article editor preview: the same sandboxed sanitiser as a save (child process, size cap,
   * per-workspace queue limit), nothing persisted or audited.
   */
  async preview(ctx: TenantContext, markdown: string): Promise<{ body: string; bodyHtml: string }> {
    return this.sanitise(markdown, ctx.workspaceId, 'body.markdown');
  }

  /** Owners/admins (and API keys with kb.write) manage the KB and see drafts. */
  canManage(ctx: TenantContext): boolean {
    if (ctx.principal.kind === 'apiKey') return ctx.principal.scopes.includes('kb.write');
    return ctx.role !== null && hasPermission(ctx.role, 'kb.write');
  }

  private async record(
    ctx: TenantContext,
    action:
      | 'kb.collection_created'
      | 'kb.collection_updated'
      | 'kb.collection_deleted'
      | 'kb.document_created'
      | 'kb.document_uploaded'
      | 'kb.document_updated'
      | 'kb.document_published'
      | 'kb.document_unpublished'
      | 'kb.document_deleted'
      | 'kb.reindex_requested',
    target: { type: 'kb_collection' | 'kb_document' | 'kb'; id: string },
    meta: Record<string, unknown> = {},
  ): Promise<void> {
    await this.deps.audit.record({
      action,
      workspaceId: ctx.workspaceId,
      actor: actorOf(ctx.principal),
      target,
      meta,
      request: ctx.meta,
    });
  }

  private event(
    ws: WorkspaceId,
    doc:
      | Pick<KbDocumentDoc, '_id' | 'version' | 'index'>
      | { _id: unknown; version: number | null; index: null },
    action: KbDocumentAction,
    session?: ClientSession,
  ): Promise<void> {
    return this.deps.events.publish(
      ws,
      {
        type: 'kb.document.changed',
        documentId: String(doc._id),
        action,
        version: doc.version,
        indexState: doc.index?.state ?? null,
      },
      session,
    );
  }

  private enqueueIngest(
    ws: WorkspaceId,
    documentId: string,
    version: number,
    requestSeq: number,
    session?: ClientSession,
    force = false,
  ): Promise<void> {
    return kbJobsSystemRepository.enqueue(
      this.deps.queue,
      {
        type: KB_INGEST_JOB,
        workspaceId: ws,
        priorityClass: 'bulk',
        payload: { documentId, version, force },
        idempotencyKey: ingestJobKey(documentId, version, requestSeq),
        maxAttempts: KB_INGEST_MAX_ATTEMPTS,
      },
      session,
    );
  }

  private async assertCollection(ws: WorkspaceId, id: string | null | undefined): Promise<void> {
    if (!id) return;
    if (!(await this.repo.findCollection(ws, id))) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'body.collectionId', message: 'collection not found' },
      ]);
    }
  }

  private async assertCapacity(ws: WorkspaceId): Promise<void> {
    const total = await this.repo.countChunks(ws);
    if (total >= this.deps.maxChunksPerWorkspace) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'KB_LIMIT_REACHED',
        `The knowledge base is full (${String(this.deps.maxChunksPerWorkspace)} chunks); delete documents before adding more`,
      );
    }
  }

  // ------------------------------------------------------------------ collections

  async listCollections(ctx: TenantContext): Promise<KbCollectionListResponse> {
    const [rows, counts] = await Promise.all([
      this.repo.listCollections(ctx.workspaceId),
      this.repo.documentCountsByCollection(ctx.workspaceId),
    ]);
    return { collections: rows.map((c) => toCollection(c, counts.get(String(c._id)) ?? 0)) };
  }

  async createCollection(
    ctx: TenantContext,
    input: CreateKbCollectionRequest,
  ): Promise<KbCollection> {
    let created: KbCollectionDoc;
    try {
      created = await this.repo.createCollection(ctx.workspaceId, input);
    } catch (err) {
      if ((err as { code?: unknown }).code === 11000) {
        throw new AppError(409, 'CONFLICT', 'A collection with this name already exists');
      }
      throw err;
    }
    await this.record(
      ctx,
      'kb.collection_created',
      { type: 'kb_collection', id: String(created._id) },
      {
        name: input.name,
      },
    );
    return toCollection(created, 0);
  }

  async updateCollection(
    ctx: TenantContext,
    id: string,
    input: UpdateKbCollectionRequest,
  ): Promise<KbCollection> {
    let updated: KbCollectionDoc | null;
    try {
      updated = await this.repo.updateCollection(ctx.workspaceId, id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      });
    } catch (err) {
      if ((err as { code?: unknown }).code === 11000) {
        throw new AppError(409, 'CONFLICT', 'A collection with this name already exists');
      }
      throw err;
    }
    if (!updated) throw AppError.notFound('Collection not found');
    await this.record(ctx, 'kb.collection_updated', { type: 'kb_collection', id }, { ...input });
    const counts = await this.repo.documentCountsByCollection(ctx.workspaceId);
    return toCollection(updated, counts.get(id) ?? 0);
  }

  async deleteCollection(ctx: TenantContext, id: string): Promise<void> {
    const ws = ctx.workspaceId;
    const outcome = await this.repo.transaction(async (session) => {
      if ((await this.repo.countDocumentsInCollection(ws, id, session)) > 0)
        return 'not_empty' as const;
      return (await this.repo.deleteCollection(ws, id, session))
        ? ('deleted' as const)
        : ('missing' as const);
    });
    if (outcome === 'missing') throw AppError.notFound('Collection not found');
    if (outcome === 'not_empty') {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'COLLECTION_NOT_EMPTY',
        'Move or delete the documents in this collection first',
      );
    }
    await this.record(ctx, 'kb.collection_deleted', { type: 'kb_collection', id });
  }

  // ------------------------------------------------------------------ documents

  async listDocuments(ctx: TenantContext, q: KbDocumentListQuery): Promise<KbDocumentListResponse> {
    const manage = this.canManage(ctx);
    if (!manage && q.status === 'draft') return { documents: [], nextBefore: null };
    const rows = await this.repo.listDocuments(
      ctx.workspaceId,
      {
        ...(q.collectionId ? { collectionId: q.collectionId } : {}),
        ...(manage ? (q.status ? { status: q.status } : {}) : { status: 'published' as const }),
        ...(q.visibility ? { visibility: q.visibility } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.indexState ? { indexState: q.indexState } : {}),
        ...(q.tag ? { tag: q.tag } : {}),
        ...(q.before ? { before: q.before } : {}),
      },
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      documents: page.map(toSummary),
      nextBefore: rows.length > q.limit ? String(page.at(-1)?._id ?? '') || null : null,
    };
  }

  /** A document the caller may see (drafts only for managers); 404 otherwise. */
  private async visibleDocument(ctx: TenantContext, id: string): Promise<KbDocumentDoc> {
    const doc = await this.repo.findDocument(ctx.workspaceId, id);
    if (!doc || (doc.status !== 'published' && !this.canManage(ctx))) {
      throw AppError.notFound('Document not found');
    }
    return doc;
  }

  async getDocument(ctx: TenantContext, id: string): Promise<KbDocument> {
    return toDocument(await this.visibleDocument(ctx, id));
  }

  /**
   * A document end customers may read (chat widget, Phase 7): published AND public only; any
   * other document, or a malformed id, is reported as missing.
   */
  async publicArticle(
    workspaceId: WorkspaceId,
    id: string,
  ): Promise<{ id: string; title: string; body: string; updatedAt: Date } | null> {
    if (!/^[a-f0-9]{24}$/.test(id)) return null;
    const doc = await this.repo.findDocument(workspaceId, id);
    if (doc?.status !== 'published' || doc.visibility !== 'public') return null;
    return { id: String(doc._id), title: doc.title, body: doc.body, updatedAt: doc.updatedAt };
  }

  private async createDocument(
    ctx: TenantContext,
    input: {
      kind: 'article' | 'file';
      title: string;
      body: string;
      bodyHtml: string;
      sourceType: KbSourceType;
      collectionId: string | null;
      status: 'draft' | 'published';
      visibility: 'internal' | 'public';
      tags: string[];
      file: KbDocumentDoc['file'];
    },
  ): Promise<{ doc: KbDocumentDoc; deduplicated: boolean }> {
    const ws = ctx.workspaceId;
    await this.assertCapacity(ws);
    await this.assertCollection(ws, input.collectionId);
    const hash = contentHash(input.body);
    if (input.body.length > 0) {
      const existing = await this.repo.findByContentHash(ws, hash);
      if (existing) return { doc: existing, deduplicated: true };
    }
    const now = new Date();
    const author = actorUserId(ctx);
    const doc = await this.repo.transaction(async (session) => {
      // Re-checked inside the transaction: a concurrent collection delete cannot leave this
      // document pointing at a missing collection (review L4).
      if (
        input.collectionId &&
        !(await this.repo.findCollection(ws, input.collectionId, session))
      ) {
        throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: 'body.collectionId', message: 'collection not found' },
        ]);
      }
      const created = await this.repo.insertDocument(
        {
          workspaceId: ws,
          kind: input.kind,
          title: input.title,
          body: input.body,
          bodyHtml: input.bodyHtml,
          sourceType: input.sourceType,
          status: input.status,
          visibility: input.visibility,
          collectionId: input.collectionId ? toObjectId(input.collectionId) : null,
          tags: input.tags,
          version: 1,
          contentHash: hash,
          authorId: author,
          updatedBy: author,
          file: input.file,
          index: {
            state: 'queued',
            indexedVersion: null,
            chunkCount: 0,
            embeddingModel: null,
            error: null,
            attempts: 0,
            progress: null,
            requestSeq: 0,
            indexSeq: 0,
            updatedAt: now,
          },
          publishedAt: input.status === 'published' ? now : null,
          createdAt: now,
          updatedAt: now,
        },
        session,
      );
      await this.repo.insertVersion(
        {
          workspaceId: ws,
          documentId: created._id,
          version: 1,
          title: input.title,
          body: input.body,
          contentHash: hash,
          size: Buffer.byteLength(input.body),
          authorId: author,
          createdAt: now,
        },
        session,
      );
      await this.enqueueIngest(ws, String(created._id), 1, 0, session);
      await this.event(ws, created, 'created', session);
      return created;
    });
    this.deps.queue.wake();
    return { doc, deduplicated: false };
  }

  async createArticle(
    ctx: TenantContext,
    input: CreateKbArticleRequest,
  ): Promise<KbDocumentResponse> {
    const { doc, deduplicated } = await this.createDocument(ctx, {
      kind: 'article',
      title: input.title,
      ...(await this.sanitise(input.body, ctx.workspaceId)),
      sourceType: 'markdown',
      collectionId: input.collectionId,
      status: input.status,
      visibility: input.visibility,
      tags: input.tags,
      file: null,
    });
    if (!deduplicated) {
      await this.record(
        ctx,
        'kb.document_created',
        { type: 'kb_document', id: String(doc._id) },
        {
          title: doc.title,
          status: doc.status,
        },
      );
    }
    return { document: toDocument(doc), deduplicated };
  }

  async uploadFile(
    ctx: TenantContext,
    fields: KbUploadFields,
    file: UploadedFile,
  ): Promise<KbDocumentResponse> {
    let extracted;
    try {
      extracted = await extractDocument(file, {}, ctx.workspaceId);
    } catch (err) {
      if (err instanceof FileRejectedError) {
        const status = err.reason === 'UNSUPPORTED_FILE_TYPE' ? 415 : 400;
        const code = status === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST';
        throw AppError.withReason(status, code, err.reason, err.message);
      }
      throw err;
    }
    // Same size cap as an article (RS-H2): a 2 MiB PDF can extract to far more text than that.
    if (extracted.body.length > KB_LIMITS.articleBodyMax) {
      throw new AppError(
        413,
        'PAYLOAD_TOO_LARGE',
        `The file contains more than ${String(KB_LIMITS.articleBodyMax)} characters of text; split it into smaller files`,
      );
    }
    const fallbackTitle = file.filename.slice(
      0,
      file.filename.length - extname(file.filename).length,
    );
    const title =
      (fields.title ?? extracted.title ?? fallbackTitle)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200) || 'Untitled';
    const { doc, deduplicated } = await this.createDocument(ctx, {
      kind: 'file',
      title,
      body: extracted.body,
      bodyHtml: extracted.html,
      sourceType: extracted.sourceType,
      collectionId: fields.collectionId ?? null,
      status: fields.status,
      visibility: fields.visibility,
      tags: fields.tags,
      file: {
        name: file.filename.slice(0, 255),
        mimeType: file.mimeType.slice(0, 100),
        size: file.bytes.length,
      },
    });
    if (!deduplicated) {
      await this.record(
        ctx,
        'kb.document_uploaded',
        { type: 'kb_document', id: String(doc._id) },
        {
          title: doc.title,
          sourceType: doc.sourceType,
          size: file.bytes.length,
        },
      );
    }
    return { document: toDocument(doc), deduplicated };
  }

  async updateDocument(
    ctx: TenantContext,
    id: string,
    input: UpdateKbDocumentRequest,
  ): Promise<KbDocument> {
    const ws = ctx.workspaceId;
    const current = await this.repo.findDocument(ws, id);
    if (!current) throw AppError.notFound('Document not found');
    if (current.version !== input.version) throw versionConflict();
    if (input.collectionId) await this.assertCollection(ws, input.collectionId);

    const safe = input.body !== undefined ? await this.sanitise(input.body, ws) : null;
    const body = safe ? safe.body : current.body;
    const title = input.title ?? current.title;
    const contentChanged = title !== current.title || body !== current.body;
    const set: Record<string, unknown> = {};
    const changed: string[] = [];
    if (title !== current.title) changed.push('title');
    if (body !== current.body) changed.push('body');
    const currentCollection = current.collectionId ? String(current.collectionId) : null;
    if (input.collectionId !== undefined && input.collectionId !== currentCollection) {
      set['collectionId'] = input.collectionId ? toObjectId(input.collectionId) : null;
      changed.push('collectionId');
    }
    if (input.visibility !== undefined && input.visibility !== current.visibility) {
      set['visibility'] = input.visibility;
      changed.push('visibility');
    }
    if (input.tags !== undefined && input.tags.join('\u0000') !== current.tags.join('\u0000')) {
      set['tags'] = input.tags;
      changed.push('tags');
    }
    if (changed.length === 0) return toDocument(current);

    const now = new Date();
    const author = actorUserId(ctx);
    set['updatedAt'] = now;
    set['updatedBy'] = author;
    if (contentChanged) {
      set['title'] = title;
      set['body'] = body;
      if (safe) set['bodyHtml'] = safe.bodyHtml;
      set['contentHash'] = contentHash(body);
      set['index.state'] = 'queued';
      set['index.error'] = null;
      set['index.progress'] = null;
      set['index.updatedAt'] = now;
    }
    // In-place growth bypasses the storage plugin (it charges inserts): reserve the size delta
    // first (StorageQuotaError, 413), give it back when the update does not happen (RS-H2).
    const growth = this.repo.storage ? storageDelta(current, set) : 0;
    if (growth > 0) await this.repo.storage?.reserve(ws, growth, 'kb.article');
    const freed: FreedBytes = { bytes: 0 };
    let updated: KbDocumentDoc | null;
    try {
      updated = await this.repo.transaction(async (session) => {
        freed.bytes = 0; // a retried transaction measures again
        const doc = await this.repo.updateDocumentIfVersion(
          ws,
          id,
          input.version,
          set,
          contentChanged,
          session,
        );
        if (!doc) return null;
        if (contentChanged) {
          await this.repo.insertVersion(
            {
              workspaceId: ws,
              documentId: doc._id,
              version: doc.version,
              title,
              body,
              contentHash: doc.contentHash,
              size: Buffer.byteLength(body),
              authorId: author,
              createdAt: now,
            },
            session,
          );
          await this.repo.pruneVersions(ws, id, KB_VERSIONS_KEPT, session, freed);
          await this.enqueueIngest(ws, id, doc.version, doc.index.requestSeq, session);
        }
        if (changed.some((c) => c === 'collectionId' || c === 'visibility')) {
          await this.repo.bumpGeneration(ws, session);
        }
        await this.event(ws, doc, 'updated', session);
        return doc;
      });
    } catch (err) {
      if (growth > 0) await this.repo.storage?.release(ws, growth, 'kb.article');
      throw err;
    }
    if (!updated) {
      if (growth > 0) await this.repo.storage?.release(ws, growth, 'kb.article');
      if (!(await this.repo.findDocument(ws, id))) throw AppError.notFound('Document not found');
      throw versionConflict();
    }
    const shrink = (growth < 0 ? -growth : 0) + freed.bytes;
    if (shrink > 0) await this.repo.storage?.release(ws, shrink, 'kb.article');
    if (contentChanged) this.deps.queue.wake();
    await this.record(
      ctx,
      'kb.document_updated',
      { type: 'kb_document', id },
      {
        fields: changed,
        version: updated.version,
      },
    );
    return toDocument(updated);
  }

  async setPublished(ctx: TenantContext, id: string, published: boolean): Promise<KbDocument> {
    const ws = ctx.workspaceId;
    const current = await this.repo.findDocument(ws, id);
    if (!current) throw AppError.notFound('Document not found');
    const status = published ? 'published' : 'draft';
    if (current.status === status) return toDocument(current);
    const now = new Date();
    const doc = await this.repo.transaction(async (session) => {
      const updated = await this.repo.setDocumentFields(
        ws,
        id,
        {
          status,
          updatedAt: now,
          updatedBy: actorUserId(ctx),
          ...(published ? { publishedAt: now } : {}),
        },
        session,
      );
      if (!updated) return null;
      await this.repo.bumpGeneration(ws, session);
      await this.event(ws, updated, published ? 'published' : 'unpublished', session);
      return updated;
    });
    if (!doc) throw AppError.notFound('Document not found');
    await this.record(
      ctx,
      published ? 'kb.document_published' : 'kb.document_unpublished',
      { type: 'kb_document', id },
      { version: doc.version },
    );
    return toDocument(doc);
  }

  async deleteDocument(ctx: TenantContext, id: string): Promise<void> {
    const ws = ctx.workspaceId;
    const doc = await this.repo.findDocument(ws, id);
    if (!doc) throw AppError.notFound('Document not found');
    const freed: FreedBytes = { bytes: 0 };
    const deleted = await this.repo.transaction(async (session) => {
      freed.bytes = 0; // a retried transaction measures again
      const ok = await this.repo.deleteDocument(ws, id, session, freed);
      if (!ok) return false;
      await this.repo.bumpGeneration(ws, session);
      await this.event(ws, { _id: doc._id, version: null, index: null }, 'deleted', session);
      return true;
    });
    if (!deleted) throw AppError.notFound('Document not found');
    await this.repo.storage?.release(ws, freed.bytes, 'kb.article');
    await this.record(
      ctx,
      'kb.document_deleted',
      { type: 'kb_document', id },
      {
        title: doc.title,
        version: doc.version,
      },
    );
  }

  async listVersions(ctx: TenantContext, id: string): Promise<KbDocumentVersionListResponse> {
    await this.visibleDocument(ctx, id);
    const rows = await this.repo.listVersions(ctx.workspaceId, id);
    return {
      versions: rows.map((v) => ({
        version: v.version,
        title: v.title,
        contentHash: v.contentHash,
        size: v.size,
        authorId: v.authorId,
        createdAt: iso(v.createdAt),
      })),
    };
  }

  async getVersion(ctx: TenantContext, id: string, version: number): Promise<KbDocumentVersion> {
    await this.visibleDocument(ctx, id);
    const v = await this.repo.findVersion(ctx.workspaceId, id, version);
    if (!v) throw AppError.notFound('Version not found');
    return {
      version: v.version,
      title: v.title,
      body: v.body,
      contentHash: v.contentHash,
      size: v.size,
      authorId: v.authorId,
      createdAt: iso(v.createdAt),
    };
  }

  async listChunks(ctx: TenantContext, id: string): Promise<KbChunkListResponse> {
    const doc = await this.visibleDocument(ctx, id);
    const version = doc.index.indexedVersion;
    if (version === null) return { indexedVersion: null, chunks: [] };
    const rows = await this.repo.listChunks(ctx.workspaceId, id, version);
    return {
      indexedVersion: version,
      chunks: rows.map((c) => ({
        id: String(c._id),
        ord: c.ord,
        headingPath: c.headingPath,
        anchor: c.anchor,
        text: c.text,
        tokenCount: c.tokenCount,
        docVersion: c.docVersion,
        embeddingModel: c.embeddingModel,
      })),
    };
  }

  async reindexDocument(ctx: TenantContext, id: string): Promise<KbDocumentQueuedResponse> {
    const ws = ctx.workspaceId;
    const doc = await this.repo.transaction(async (session) => {
      const updated = await this.repo.setDocumentFields(
        ws,
        id,
        {
          'index.state': 'queued',
          'index.error': null,
          'index.progress': null,
          'index.updatedAt': new Date(),
        },
        session,
        { 'index.requestSeq': 1 },
      );
      if (!updated) return null;
      await this.enqueueIngest(ws, id, updated.version, updated.index.requestSeq, session, true);
      await this.event(ws, updated, 'index_queued', session);
      return updated;
    });
    if (!doc) throw AppError.notFound('Document not found');
    this.deps.queue.wake();
    await this.record(
      ctx,
      'kb.reindex_requested',
      { type: 'kb_document', id },
      { version: doc.version },
    );
    return { queued: true, document: toSummary(doc) };
  }

  /**
   * Backfill / re-embed: queues `stale` documents (not indexed at their current version with
   * the current model, or failed/stuck) or every document. Idempotent per request.
   */
  async reindexAll(ctx: TenantContext, scope: 'stale' | 'all'): Promise<KbReindexResponse> {
    const ws = ctx.workspaceId;
    const model = this.deps.embeddings.model;
    const docs = await this.repo.allDocumentIndexInfo(ws);
    const targets = docs.filter(
      (d) =>
        scope === 'all' ||
        d.index.state === 'failed' ||
        d.index.state === 'queued' ||
        d.index.indexedVersion !== d.version ||
        d.index.embeddingModel !== model,
    );
    let queued = 0;
    for (const t of targets) {
      const id = String(t._id);
      const updated = await this.repo.setDocumentFields(
        ws,
        id,
        { 'index.state': 'queued', 'index.error': null, 'index.updatedAt': new Date() },
        undefined,
        { 'index.requestSeq': 1 },
      );
      if (!updated) continue;
      await this.enqueueIngest(
        ws,
        id,
        updated.version,
        updated.index.requestSeq,
        undefined,
        scope === 'all',
      );
      queued++;
    }
    if (queued > 0) this.deps.queue.wake();
    await this.record(ctx, 'kb.reindex_requested', { type: 'kb', id: ws }, { scope, queued });
    return { queued };
  }

  async status(ctx: TenantContext): Promise<KbStatusResponse> {
    const ws = ctx.workspaceId;
    const e = this.deps.embeddings;
    const [byIndexState, chunks, stale, used] = await Promise.all([
      this.repo.indexStateCounts(ws),
      this.repo.countChunks(ws),
      this.repo.countStaleChunks(ws, e.model),
      this.repo.embeddingUsage(ws),
    ]);
    const total = Object.values(byIndexState).reduce((a, b) => a + b, 0);
    return {
      documents: { total, byIndexState },
      chunks: { total: chunks, limit: this.deps.maxChunksPerWorkspace, stale },
      embeddings: {
        provider: e.name,
        model: e.model,
        dimensions: e.dimensions,
        circuit: e.circuitState(),
        dailyQuota: { used, limit: this.deps.dailyEmbeddingQuota },
      },
    };
  }
}

/**
 * Stored-size change of a document after `$set` of `set` (top-level fields; dotted index fields
 * are small and left to the nightly storage reconciliation).
 */
function storageDelta(current: KbDocumentDoc, set: Record<string, unknown>): number {
  const next: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(set)) if (!k.includes('.')) next[k] = v;
  return bsonBytes(next) - bsonBytes(current);
}
