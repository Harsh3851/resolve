/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import mongoose, { Schema, type ClientSession, type Connection, type Model } from 'mongoose';
import type { KbDocumentStatus, KbIndexState, KbSourceType, KbVisibility } from '@resolve/shared';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import { whenConnected } from '../../infra/mongo/indexes.js';
import { markSystemSchema } from '../../infra/mongo/tenancy-plugin.js';
import { storageQuotaFor, type StorageQuota } from '../../infra/storage/storage-quota.js';

/*
 * Knowledge base collections (ARCHITECTURE 3.2, Phase 4). Every schema carries `workspaceId`,
 * every index leads with it, and every method below takes the workspace from the caller's
 * tenant context: the tenancy plugin rejects any operation whose filter does not equal the
 * current scope (ADR-0007).
 */

type ObjectId = mongoose.Types.ObjectId;
const { ObjectId } = mongoose.Types;

/**
 * Marks a server-built operator object (`{ $in: [...] }`) as trusted: `sanitizeFilter` is on
 * globally and would otherwise wrap it in `$eq`. Only ever used on values built here.
 */
const op = <T extends object>(value: T): T => mongoose.trusted<T>(value);

export interface KbCollectionDoc {
  _id: ObjectId;
  workspaceId: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface KbIndexDoc {
  state: KbIndexState;
  indexedVersion: number | null;
  chunkCount: number;
  embeddingModel: string | null;
  error: string | null;
  attempts: number;
  progress: { embedded: number; total: number } | null;
  /** Bumped by every explicit re-index request (part of the job idempotency key). */
  requestSeq: number;
  /**
   * Bumped by every successful flip, including a same-version re-index (model backfill): the
   * vector cache reloads a document whenever this changes (review H2).
   */
  indexSeq: number;
  updatedAt: Date;
}

export interface KbDocumentDoc {
  _id: ObjectId;
  workspaceId: string;
  kind: 'article' | 'file';
  title: string;
  body: string;
  /** Sanitised HTML render of `body` (review H1). */
  bodyHtml: string;
  sourceType: KbSourceType;
  status: KbDocumentStatus;
  visibility: KbVisibility;
  collectionId: ObjectId | null;
  tags: string[];
  version: number;
  contentHash: string;
  authorId: string | null;
  updatedBy: string | null;
  file: { name: string; mimeType: string; size: number } | null;
  index: KbIndexDoc;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface KbVersionDoc {
  _id: ObjectId;
  workspaceId: string;
  documentId: ObjectId;
  version: number;
  title: string;
  body: string;
  contentHash: string;
  size: number;
  authorId: string | null;
  createdAt: Date;
}

export interface KbChunkDoc {
  _id: ObjectId;
  workspaceId: string;
  documentId: ObjectId;
  docVersion: number;
  ord: number;
  headingPath: string[];
  anchor: string | null;
  context: string;
  text: string;
  tokenCount: number;
  hash: string;
  /** Flagged by the AI layer's passage scan at ingest (looks like a prompt injection, Phase 5). */
  suspicious?: boolean;
  /** float32 little-endian x dims (BinData). */
  embedding: Buffer;
  embeddingModel: string;
  dims: number;
  createdAt: Date;
}

export interface KbStateDoc {
  _id: ObjectId;
  workspaceId: string;
  /** Bumped (in the same transaction) by every change that affects retrieval. */
  generation: number;
  /** UTC day (YYYY-MM-DD) of `embedCount`. */
  embedDay: string | null;
  /** Chunks embedded on `embedDay` (per-workspace daily quota). */
  embedCount: number;
  updatedAt: Date;
}

const collectionSchema = new Schema<KbCollectionDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'kb_collections', versionKey: false },
);
collectionSchema.index({ workspaceId: 1, name: 1 }, { unique: true });

const indexSubSchema = new Schema<KbIndexDoc>(
  {
    state: { type: String, enum: ['queued', 'processing', 'ready', 'failed'], required: true },
    indexedVersion: { type: Number, default: null },
    chunkCount: { type: Number, default: 0 },
    embeddingModel: { type: String, default: null },
    error: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    progress: { type: Schema.Types.Mixed, default: null },
    requestSeq: { type: Number, default: 0 },
    indexSeq: { type: Number, default: 0 },
    updatedAt: { type: Date, required: true },
  },
  { _id: false },
);

const documentSchema = new Schema<KbDocumentDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    kind: { type: String, enum: ['article', 'file'], required: true },
    title: { type: String, required: true },
    body: { type: String, default: '' },
    bodyHtml: { type: String, default: '' },
    sourceType: { type: String, enum: ['markdown', 'html', 'text', 'pdf'], required: true },
    status: { type: String, enum: ['draft', 'published'], required: true },
    visibility: { type: String, enum: ['internal', 'public'], required: true },
    collectionId: { type: Schema.Types.ObjectId, default: null },
    tags: { type: [String], default: [] },
    version: { type: Number, required: true },
    contentHash: { type: String, required: true },
    authorId: { type: String, default: null },
    updatedBy: { type: String, default: null },
    file: { type: Schema.Types.Mixed, default: null },
    index: { type: indexSubSchema, required: true },
    publishedAt: { type: Date, default: null },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'kb_documents', versionKey: false, minimize: false },
);
documentSchema.index({ workspaceId: 1, _id: -1 });
documentSchema.index({ workspaceId: 1, contentHash: 1 });
documentSchema.index({ workspaceId: 1, collectionId: 1 });
documentSchema.index({ workspaceId: 1, 'index.state': 1 });

const versionSchema = new Schema<KbVersionDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    documentId: { type: Schema.Types.ObjectId, required: true },
    version: { type: Number, required: true },
    title: { type: String, required: true },
    body: { type: String, default: '' },
    contentHash: { type: String, required: true },
    size: { type: Number, required: true },
    authorId: { type: String, default: null },
    createdAt: { type: Date, required: true },
  },
  { collection: 'kb_document_versions', versionKey: false },
);
versionSchema.index({ workspaceId: 1, documentId: 1, version: -1 }, { unique: true });

const chunkSchema = new Schema<KbChunkDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    documentId: { type: Schema.Types.ObjectId, required: true },
    docVersion: { type: Number, required: true },
    ord: { type: Number, required: true },
    headingPath: { type: [String], default: [] },
    anchor: { type: String, default: null },
    context: { type: String, default: '' },
    text: { type: String, required: true },
    tokenCount: { type: Number, required: true },
    hash: { type: String, required: true },
    suspicious: { type: Boolean, default: false },
    embedding: { type: Buffer, required: true },
    embeddingModel: { type: String, required: true },
    dims: { type: Number, required: true },
    createdAt: { type: Date, required: true },
  },
  { collection: 'kb_chunks', versionKey: false },
);
chunkSchema.index({ workspaceId: 1, documentId: 1, docVersion: 1, ord: 1 }, { unique: true });
chunkSchema.index({ workspaceId: 1, embeddingModel: 1 });
chunkSchema.index(
  { workspaceId: 1, context: 'text', text: 'text' },
  { weights: { context: 2, text: 1 }, default_language: 'english', name: 'kb_chunks_text' },
);

const stateSchema = new Schema<KbStateDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    generation: { type: Number, required: true },
    embedDay: { type: String, default: null },
    embedCount: { type: Number, default: 0 },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'kb_state', versionKey: false },
);
stateSchema.index({ workspaceId: 1 }, { unique: true });

/**
 * Platform-wide daily embedding usage (release sweep RS-H2): one document per UTC day, shared by
 * every workspace and instance, so the sum of all tenants cannot exceed the provider allowance.
 * A system collection (no workspace); only kb/system-repository.ts touches it.
 */
export interface KbPlatformUsageDoc {
  /** `embed:<YYYY-MM-DD>` */
  _id: string;
  count: number;
  expiresAt: Date;
}
const platformUsageSchema = markSystemSchema(
  new Schema<KbPlatformUsageDoc>(
    {
      _id: { type: String, required: true },
      count: { type: Number, required: true },
      expiresAt: { type: Date, required: true },
    },
    { collection: 'kb_platform_usage', versionKey: false },
  ),
);
platformUsageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export interface KbModels {
  collections: Model<KbCollectionDoc>;
  documents: Model<KbDocumentDoc>;
  versions: Model<KbVersionDoc>;
  chunks: Model<KbChunkDoc>;
  state: Model<KbStateDoc>;
  platformUsage: Model<KbPlatformUsageDoc>;
}

function model<T>(connection: Connection, name: string, schema: Schema<T>): Model<T> {
  return (connection.models[name] as Model<T> | undefined) ?? connection.model<T>(name, schema);
}

export function kbModels(connection: Connection): KbModels {
  return {
    collections: model(connection, 'KbCollection', collectionSchema),
    documents: model(connection, 'KbDocument', documentSchema),
    versions: model(connection, 'KbDocumentVersion', versionSchema),
    chunks: model(connection, 'KbChunk', chunkSchema),
    state: model(connection, 'KbState', stateSchema),
    platformUsage: model(connection, 'KbPlatformUsage', platformUsageSchema),
  };
}

export function toObjectId(id: string): ObjectId {
  return new ObjectId(id);
}

/** Lean documents may return BinData as bson Binary; normalise to bytes. */
export function binaryBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  const inner = (value as { buffer?: unknown } | null)?.buffer;
  if (inner instanceof Uint8Array) return inner;
  throw new Error('embedding is not binary data');
}

type Session = ClientSession | undefined;
const withSession = (session: Session) => (session ? { session } : {});

/** Collects the bytes a delete freed, so the caller releases them after its transaction commits. */
export interface FreedBytes {
  bytes: number;
}

/** BSON size of a document as stored (the server adds the 12-byte `_id` field, about 17 bytes). */
export const bsonBytes = (doc: object): number => mongoose.mongo.BSON.calculateObjectSize(doc) + 17;

export interface DocumentFilter {
  collectionId?: string;
  status?: KbDocumentStatus;
  visibility?: KbVisibility;
  kind?: 'article' | 'file';
  indexState?: KbIndexState;
  tag?: string;
  before?: string;
}

/** Metadata the vector cache keeps per searchable document. */
export interface IndexedDocMeta {
  id: string;
  indexedVersion: number;
  /** Flip counter: changes on every re-index of the document (same version included). */
  indexSeq: number;
  embeddingModel: string | null;
  title: string;
  status: KbDocumentStatus;
  visibility: KbVisibility;
  collectionId: string | null;
  sourceType: KbSourceType;
}

export interface ChunkVectorRow {
  id: string;
  documentId: string;
  docVersion: number;
  embedding: Uint8Array;
}

export class KbRepository {
  readonly m: KbModels;

  constructor(readonly connection: Connection) {
    this.m = kbModels(connection);
  }

  /**
   * Workspace storage accounting (release sweep RS-H2, infra/storage/storage-quota.ts), or null
   * when it is off (tests, tools). Inserts through create() are charged by the global plugin;
   * chunk upserts and deletes are accounted here.
   */
  get storage(): StorageQuota | null {
    return storageQuotaFor(this.connection);
  }

  /** Stored bytes of the rows matching `filter` (0 when accounting is off: no extra query). */
  private async storedBytes<T>(
    model: Model<T>,
    filter: Record<string, unknown>,
    session?: Session,
  ): Promise<number> {
    if (!this.storage) return 0;
    const agg = model.aggregate<{ bytes: number }>([
      { $match: filter },
      { $group: { _id: null, bytes: { $sum: { $bsonSize: '$$ROOT' } } } },
    ]);
    if (session) agg.session(session);
    const [row] = await agg.exec();
    return row?.bytes ?? 0;
  }

  private async release(ws: WorkspaceId, bytes: number, kind: string): Promise<void> {
    if (bytes > 0) await this.storage?.release(ws, bytes, kind);
  }

  /**
   * Creates the KB collections and indexes if missing. Production runs with autoIndex off, and
   * `$text` search needs the text index, so the module ensures them before first use.
   */
  async ensureIndexes(): Promise<void> {
    await whenConnected(this.connection);
    for (const model of Object.values(this.m) as Model<unknown>[]) {
      try {
        await model.createCollection();
      } catch (err) {
        // 48 NamespaceExists: created concurrently by another instance or by autoIndex.
        if ((err as { code?: unknown }).code !== 48) throw err;
      }
      await model.createIndexes();
    }
  }

  /** Runs `fn` in a Mongo transaction (outbox writes, cascades). */
  async transaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.connection.transaction(fn);
  }

  // ------------------------------------------------------------------ state / generation

  async bumpGeneration(ws: WorkspaceId, session?: Session): Promise<void> {
    await this.m.state.updateOne(
      { workspaceId: ws },
      { $inc: { generation: 1 }, $set: { updatedAt: new Date() } },
      { upsert: true, ...withSession(session) },
    );
  }

  /**
   * Reserves `n` chunk embeddings against today's per-workspace quota; false when it would be
   * exceeded. Atomic: the day roll-over and the conditional increment are single updates.
   */
  async reserveEmbeddings(
    ws: WorkspaceId,
    n: number,
    quota: number,
    now = new Date(),
  ): Promise<boolean> {
    const day = now.toISOString().slice(0, 10);
    try {
      // Rolls over only to a LATER day (re-review 3): a reservation dated before midnight that
      // arrives after the roll-over must not move the counter back and wipe today's count.
      await this.m.state.updateOne(
        { workspaceId: ws, embedDay: op({ $not: { $gte: day } }) },
        {
          $set: { embedDay: day, embedCount: 0 },
          $setOnInsert: { generation: 0, updatedAt: new Date() },
        },
        { upsert: true },
      );
    } catch (err) {
      if ((err as { code?: unknown }).code !== 11000) throw err; // today's document already exists
    }
    const r = await this.m.state.updateOne(
      { workspaceId: ws, embedDay: day, embedCount: op({ $lte: quota - n }) },
      { $inc: { embedCount: n } },
    );
    return r.modifiedCount === 1;
  }

  /**
   * Gives back units taken by reserveEmbeddings (the attempt failed): `now` is the reservation's
   * time, so units taken before midnight go back to that day.
   */
  async refundEmbeddings(ws: WorkspaceId, n: number, now = new Date()): Promise<void> {
    const day = now.toISOString().slice(0, 10);
    await this.m.state.updateOne(
      { workspaceId: ws, embedDay: day, embedCount: op({ $gte: n }) },
      { $inc: { embedCount: -n } },
    );
  }

  async embeddingUsage(ws: WorkspaceId, now = new Date()): Promise<number> {
    const day = now.toISOString().slice(0, 10);
    const doc = await this.m.state
      .findOne({ workspaceId: ws }, { embedDay: 1, embedCount: 1 })
      .lean();
    return doc?.embedDay === day ? doc.embedCount : 0;
  }

  async generation(ws: WorkspaceId): Promise<number> {
    const doc = await this.m.state.findOne({ workspaceId: ws }, { generation: 1 }).lean();
    return doc?.generation ?? 0;
  }

  // ------------------------------------------------------------------ collections

  listCollections(ws: WorkspaceId): Promise<KbCollectionDoc[]> {
    return this.m.collections
      .find({ workspaceId: ws })
      .sort({ name: 1 })
      .lean<KbCollectionDoc[]>()
      .exec();
  }

  findCollection(ws: WorkspaceId, id: string, session?: Session): Promise<KbCollectionDoc | null> {
    return this.m.collections
      .findOne({ workspaceId: ws, _id: toObjectId(id) })
      .session(session ?? null)
      .lean<KbCollectionDoc>()
      .exec();
  }

  async createCollection(
    ws: WorkspaceId,
    input: { name: string; description: string },
  ): Promise<KbCollectionDoc> {
    const now = new Date();
    const [doc] = await this.m.collections.create([
      {
        workspaceId: ws,
        name: input.name,
        description: input.description,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    if (!doc) throw new Error('collection insert returned nothing');
    return doc.toObject();
  }

  updateCollection(
    ws: WorkspaceId,
    id: string,
    set: { name?: string; description?: string },
  ): Promise<KbCollectionDoc | null> {
    return this.m.collections
      .findOneAndUpdate(
        { workspaceId: ws, _id: toObjectId(id) },
        { $set: { ...set, updatedAt: new Date() } },
        { new: true },
      )
      .lean<KbCollectionDoc>()
      .exec();
  }

  async deleteCollection(ws: WorkspaceId, id: string, session?: Session): Promise<boolean> {
    const r = await this.m.collections.deleteOne(
      { workspaceId: ws, _id: toObjectId(id) },
      withSession(session),
    );
    return r.deletedCount === 1;
  }

  async documentCountsByCollection(ws: WorkspaceId): Promise<Map<string, number>> {
    const rows = await this.m.documents.aggregate<{ _id: ObjectId | null; n: number }>([
      { $match: { workspaceId: ws } },
      { $group: { _id: '$collectionId', n: { $sum: 1 } } },
    ]);
    return new Map(rows.filter((r) => r._id).map((r) => [String(r._id), r.n]));
  }

  async countDocumentsInCollection(
    ws: WorkspaceId,
    id: string,
    session?: Session,
  ): Promise<number> {
    return this.m.documents
      .countDocuments({ workspaceId: ws, collectionId: toObjectId(id) })
      .session(session ?? null);
  }

  // ------------------------------------------------------------------ documents

  async listDocuments(ws: WorkspaceId, f: DocumentFilter, limit: number): Promise<KbDocumentDoc[]> {
    const filter: Record<string, unknown> = { workspaceId: ws };
    if (f.collectionId) filter['collectionId'] = toObjectId(f.collectionId);
    if (f.status) filter['status'] = f.status;
    if (f.visibility) filter['visibility'] = f.visibility;
    if (f.kind) filter['kind'] = f.kind;
    if (f.indexState) filter['index.state'] = f.indexState;
    if (f.tag) filter['tags'] = f.tag;
    if (f.before) filter['_id'] = op({ $lt: toObjectId(f.before) });
    return this.m.documents
      .find(filter, { body: 0, bodyHtml: 0 })
      .sort({ _id: -1 })
      .limit(limit)
      .lean<KbDocumentDoc[]>()
      .exec();
  }

  findDocument(ws: WorkspaceId, id: string, session?: Session): Promise<KbDocumentDoc | null> {
    return this.m.documents
      .findOne({ workspaceId: ws, _id: toObjectId(id) })
      .session(session ?? null)
      .lean<KbDocumentDoc>()
      .exec();
  }

  findByContentHash(ws: WorkspaceId, hash: string): Promise<KbDocumentDoc | null> {
    return this.m.documents
      .findOne({ workspaceId: ws, contentHash: hash })
      .sort({ _id: 1 })
      .lean<KbDocumentDoc>()
      .exec();
  }

  async insertDocument(
    doc: Omit<KbDocumentDoc, '_id'>,
    session: ClientSession,
  ): Promise<KbDocumentDoc> {
    const [created] = await this.m.documents.create([doc], { session });
    if (!created) throw new Error('document insert returned nothing');
    return created.toObject();
  }

  /**
   * Optimistic update: applies `set` only when the stored version still equals `expected`.
   * `bump` increments the version (content changes). Returns null on a version mismatch.
   */
  updateDocumentIfVersion(
    ws: WorkspaceId,
    id: string,
    expected: number,
    set: Record<string, unknown>,
    bump: boolean,
    session: ClientSession,
  ): Promise<KbDocumentDoc | null> {
    return this.m.documents
      .findOneAndUpdate(
        { workspaceId: ws, _id: toObjectId(id), version: expected },
        { $set: set, ...(bump ? { $inc: { version: 1 } } : {}) },
        { new: true, session },
      )
      .lean<KbDocumentDoc>()
      .exec();
  }

  setDocumentFields(
    ws: WorkspaceId,
    id: string,
    set: Record<string, unknown>,
    session?: Session,
    inc?: Record<string, number>,
  ): Promise<KbDocumentDoc | null> {
    return this.m.documents
      .findOneAndUpdate(
        { workspaceId: ws, _id: toObjectId(id) },
        { $set: set, ...(inc ? { $inc: inc } : {}) },
        { new: true, ...withSession(session) },
      )
      .lean<KbDocumentDoc>()
      .exec();
  }

  /** Updates the index status only while the document is still at `version` (job progress). */
  async setIndexIfVersion(
    ws: WorkspaceId,
    id: string,
    version: number,
    index: Partial<KbIndexDoc>,
    session?: Session,
    opts: { bumpIndexSeq?: boolean } = {},
  ): Promise<KbDocumentDoc | null> {
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(index)) set[`index.${k}`] = v;
    set['index.updatedAt'] = new Date();
    return this.m.documents
      .findOneAndUpdate(
        { workspaceId: ws, _id: toObjectId(id), version },
        { $set: set, ...(opts.bumpIndexSeq ? { $inc: { 'index.indexSeq': 1 } } : {}) },
        {
          new: true,
          ...withSession(session),
        },
      )
      .lean<KbDocumentDoc>()
      .exec();
  }

  async deleteDocument(
    ws: WorkspaceId,
    id: string,
    session: ClientSession,
    freed?: FreedBytes,
  ): Promise<boolean> {
    const oid = toObjectId(id);
    if (freed) {
      // One session runs one operation at a time inside a transaction: measure sequentially.
      freed.bytes += await this.storedBytes(
        this.m.documents,
        { workspaceId: ws, _id: oid },
        session,
      );
      freed.bytes += await this.storedBytes(
        this.m.versions,
        { workspaceId: ws, documentId: oid },
        session,
      );
      freed.bytes += await this.storedBytes(
        this.m.chunks,
        { workspaceId: ws, documentId: oid },
        session,
      );
    }
    const r = await this.m.documents.deleteOne({ workspaceId: ws, _id: oid }, { session });
    await this.m.versions.deleteMany({ workspaceId: ws, documentId: oid }, { session });
    await this.m.chunks.deleteMany({ workspaceId: ws, documentId: oid }, { session });
    return r.deletedCount === 1;
  }

  async allDocumentIndexInfo(
    ws: WorkspaceId,
  ): Promise<Pick<KbDocumentDoc, '_id' | 'version' | 'index'>[]> {
    return this.m.documents
      .find({ workspaceId: ws }, { version: 1, index: 1 })
      .lean<Pick<KbDocumentDoc, '_id' | 'version' | 'index'>[]>()
      .exec();
  }

  async indexStateCounts(ws: WorkspaceId): Promise<Record<KbIndexState, number>> {
    const out: Record<KbIndexState, number> = { queued: 0, processing: 0, ready: 0, failed: 0 };
    const rows = await this.m.documents.aggregate<{ _id: KbIndexState; n: number }>([
      { $match: { workspaceId: ws } },
      { $group: { _id: '$index.state', n: { $sum: 1 } } },
    ]);
    for (const r of rows) out[r._id] = r.n;
    return out;
  }

  /** Documents with a searchable version (for the vector cache). */
  async indexedDocuments(ws: WorkspaceId): Promise<IndexedDocMeta[]> {
    const rows = await this.m.documents
      .find(
        { workspaceId: ws, 'index.indexedVersion': op({ $ne: null }) },
        {
          title: 1,
          status: 1,
          visibility: 1,
          collectionId: 1,
          sourceType: 1,
          'index.indexedVersion': 1,
          'index.indexSeq': 1,
          'index.embeddingModel': 1,
        },
      )
      .lean<
        Pick<
          KbDocumentDoc,
          '_id' | 'title' | 'status' | 'visibility' | 'collectionId' | 'sourceType' | 'index'
        >[]
      >()
      .exec();
    return rows.map((r) => ({
      id: String(r._id),
      indexedVersion: r.index.indexedVersion ?? 0,
      indexSeq: r.index.indexSeq,
      embeddingModel: r.index.embeddingModel,
      title: r.title,
      status: r.status,
      visibility: r.visibility,
      collectionId: r.collectionId ? String(r.collectionId) : null,
      sourceType: r.sourceType,
    }));
  }

  // ------------------------------------------------------------------ versions

  async insertVersion(doc: Omit<KbVersionDoc, '_id'>, session: ClientSession): Promise<void> {
    await this.m.versions.create([doc], { session });
  }

  /** Keeps the newest `keep` versions of a document. */
  async pruneVersions(
    ws: WorkspaceId,
    documentId: string,
    keep: number,
    session: ClientSession,
    freed?: FreedBytes,
  ): Promise<void> {
    const oid = toObjectId(documentId);
    const old = await this.m.versions
      .find({ workspaceId: ws, documentId: oid }, { _id: 1 })
      .sort({ version: -1 })
      .skip(keep)
      .session(session)
      .lean();
    if (old.length === 0) return;
    const filter = { workspaceId: ws, documentId: oid, _id: op({ $in: old.map((o) => o._id) }) };
    if (freed) freed.bytes += await this.storedBytes(this.m.versions, filter, session);
    await this.m.versions.deleteMany(filter, { session });
  }

  listVersions(ws: WorkspaceId, documentId: string): Promise<Omit<KbVersionDoc, 'body'>[]> {
    return this.m.versions
      .find({ workspaceId: ws, documentId: toObjectId(documentId) }, { body: 0 })
      .sort({ version: -1 })
      .lean<Omit<KbVersionDoc, 'body'>[]>()
      .exec();
  }

  findVersion(ws: WorkspaceId, documentId: string, version: number): Promise<KbVersionDoc | null> {
    return this.m.versions
      .findOne({ workspaceId: ws, documentId: toObjectId(documentId), version })
      .lean<KbVersionDoc>()
      .exec();
  }

  // ------------------------------------------------------------------ chunks

  countChunks(ws: WorkspaceId): Promise<number> {
    return this.m.chunks.countDocuments({ workspaceId: ws });
  }

  countChunksExcept(ws: WorkspaceId, documentId: string): Promise<number> {
    return this.m.chunks.countDocuments({
      workspaceId: ws,
      documentId: op({ $ne: toObjectId(documentId) }),
    });
  }

  countStaleChunks(ws: WorkspaceId, model: string): Promise<number> {
    return this.m.chunks.countDocuments({ workspaceId: ws, embeddingModel: op({ $ne: model }) });
  }

  /** Existing vectors of a document (any version) by chunk hash, for re-use on re-index. */
  async vectorsByHash(
    ws: WorkspaceId,
    documentId: string,
    model: string,
  ): Promise<Map<string, Uint8Array>> {
    const rows = await this.m.chunks
      .find(
        { workspaceId: ws, documentId: toObjectId(documentId), embeddingModel: model },
        { hash: 1, embedding: 1 },
      )
      .lean<Pick<KbChunkDoc, 'hash' | 'embedding'>[]>()
      .exec();
    return new Map(rows.map((r) => [r.hash, binaryBytes(r.embedding)]));
  }

  /**
   * Writes the chunks of one (document, version): an upsert per ordinal, then rows beyond the
   * new count are removed. Idempotent, and two concurrent runs of the same version (a worker
   * that lost its lease and its successor) converge on the same rows without a window in
   * which the version has no chunks.
   */
  async replaceVersionChunks(
    ws: WorkspaceId,
    documentId: string,
    version: number,
    chunks: Omit<KbChunkDoc, '_id' | 'workspaceId' | 'documentId' | 'docVersion'>[],
  ): Promise<void> {
    const oid = toObjectId(documentId);
    for (let i = 0; i < chunks.length; i += 200) {
      const batch = chunks.slice(i, i + 200);
      // Upserts bypass the storage plugin (it charges create/insertMany): charge the growth
      // over the rows they replace here, before writing (StorageQuotaError refuses the batch).
      if (this.storage) {
        const written = batch.reduce(
          (sum, c) =>
            sum + bsonBytes({ ...c, workspaceId: ws, documentId: oid, docVersion: version }),
          0,
        );
        const replaced = await this.storedBytes(this.m.chunks, {
          workspaceId: ws,
          documentId: oid,
          docVersion: version,
          ord: { $in: batch.map((c) => c.ord) },
        });
        if (written > replaced) await this.storage.reserve(ws, written - replaced, 'kb.chunks');
        else await this.release(ws, replaced - written, 'kb.chunks');
      }
      await this.m.chunks.bulkWrite(
        batch.map((c) => ({
          replaceOne: {
            filter: { workspaceId: ws, documentId: oid, docVersion: version, ord: c.ord },
            replacement: { ...c, workspaceId: ws, documentId: oid, docVersion: version },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    }
    const beyond = {
      workspaceId: ws,
      documentId: oid,
      docVersion: version,
      ord: op({ $gte: chunks.length }),
    };
    const bytes = await this.storedBytes(this.m.chunks, beyond);
    await this.m.chunks.deleteMany(beyond);
    await this.release(ws, bytes, 'kb.chunks');
  }

  countVersionChunks(ws: WorkspaceId, documentId: string, version: number): Promise<number> {
    return this.m.chunks.countDocuments({
      workspaceId: ws,
      documentId: toObjectId(documentId),
      docVersion: version,
    });
  }

  async deleteChunksExceptVersion(
    ws: WorkspaceId,
    documentId: string,
    keep: number | null,
  ): Promise<void> {
    const filter = {
      workspaceId: ws,
      documentId: toObjectId(documentId),
      ...(keep === null ? {} : { docVersion: op({ $ne: keep }) }),
    };
    const bytes = await this.storedBytes(this.m.chunks, filter);
    await this.m.chunks.deleteMany(filter);
    await this.release(ws, bytes, 'kb.chunks');
  }

  async deleteVersionChunks(
    ws: WorkspaceId,
    documentId: string,
    version: number,
    session?: Session,
  ): Promise<void> {
    const filter = { workspaceId: ws, documentId: toObjectId(documentId), docVersion: version };
    const bytes = await this.storedBytes(this.m.chunks, filter, session);
    await this.m.chunks.deleteMany(filter, withSession(session));
    await this.release(ws, bytes, 'kb.chunks');
  }

  listChunks(
    ws: WorkspaceId,
    documentId: string,
    version: number,
  ): Promise<Omit<KbChunkDoc, 'embedding'>[]> {
    return this.m.chunks
      .find(
        { workspaceId: ws, documentId: toObjectId(documentId), docVersion: version },
        { embedding: 0 },
      )
      .sort({ ord: 1 })
      .lean<Omit<KbChunkDoc, 'embedding'>[]>()
      .exec();
  }

  getChunks(ws: WorkspaceId, ids: string[]): Promise<Omit<KbChunkDoc, 'embedding'>[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.m.chunks
      .find({ workspaceId: ws, _id: op({ $in: ids.map(toObjectId) }) }, { embedding: 0 })
      .lean<Omit<KbChunkDoc, 'embedding'>[]>()
      .exec();
  }

  private vectorFilter(ws: WorkspaceId, docs: { id: string; version: number }[], model: string) {
    // Exact (document, version) pairs in the query (review M4): other versions are never read.
    return {
      workspaceId: ws,
      embeddingModel: model,
      $or: docs.map((d) => ({ documentId: toObjectId(d.id), docVersion: d.version })),
    };
  }

  async countChunkVectors(
    ws: WorkspaceId,
    docs: { id: string; version: number }[],
    model: string,
  ): Promise<number> {
    let n = 0;
    for (let i = 0; i < docs.length; i += 200) {
      n += await this.m.chunks.countDocuments(this.vectorFilter(ws, docs.slice(i, i + 200), model));
    }
    return n;
  }

  /** Streams the vectors of the given (document, version) pairs embedded with `model`. */
  async eachChunkVector(
    ws: WorkspaceId,
    docs: { id: string; version: number }[],
    model: string,
    fn: (row: ChunkVectorRow) => void,
  ): Promise<void> {
    for (let i = 0; i < docs.length; i += 200) {
      const cursor = this.m.chunks
        .find(this.vectorFilter(ws, docs.slice(i, i + 200), model), {
          documentId: 1,
          docVersion: 1,
          embedding: 1,
        })
        .sort({ documentId: 1, ord: 1 })
        .lean<Pick<KbChunkDoc, '_id' | 'documentId' | 'docVersion' | 'embedding'>>()
        .batchSize(500)
        .cursor();
      for await (const r of cursor) {
        fn({
          id: String(r._id),
          documentId: String(r.documentId),
          docVersion: r.docVersion,
          embedding: binaryBytes(r.embedding),
        });
      }
    }
  }

  /** Mongo `$text` search over this workspace's chunks (the lexical half of hybrid search). */
  async textSearch(
    ws: WorkspaceId,
    query: string,
    limit: number,
    maxTimeMS = 500,
  ): Promise<{ _id: ObjectId; documentId: ObjectId; docVersion: number; score: number }[]> {
    try {
      return await this.m.chunks
        .aggregate<{ _id: ObjectId; documentId: ObjectId; docVersion: number; score: number }>([
          { $match: { workspaceId: ws, $text: { $search: query } } },
          { $project: { documentId: 1, docVersion: 1, score: { $meta: 'textScore' } } },
          { $sort: { score: -1 } },
          { $limit: limit },
        ])
        .option({ maxTimeMS });
    } catch (err) {
      // 50 MaxTimeMSExpired: the lexical half is skipped rather than stalling the search.
      if ((err as { code?: unknown }).code === 50) return [];
      throw err;
    }
  }
}
