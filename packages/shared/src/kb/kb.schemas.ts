import * as z from 'zod';
import { isoDateTimeSchema, labelSchema, ulidSchema } from '../common/primitives.js';

/**
 * Knowledge base contracts (Phase 4). KB records live in MongoDB, so their ids are ObjectId hex
 * strings; workspace and user references stay ULIDs (ADR-0005).
 */
export const kbIdSchema = z
  .string()
  .regex(/^[0-9a-f]{24}$/, 'must be a 24-character lower-case hex id')
  .meta({ example: '674a1c2e9b1d4c0012ab34cd' });

export const KB_DOCUMENT_STATUSES = ['draft', 'published'] as const;
export const kbDocumentStatusSchema = z.enum(KB_DOCUMENT_STATUSES);
export type KbDocumentStatus = z.infer<typeof kbDocumentStatusSchema>;

/** `internal`: agents only. `public`: may also be shown to end customers (widget, Phase 7). */
export const KB_VISIBILITIES = ['internal', 'public'] as const;
export const kbVisibilitySchema = z.enum(KB_VISIBILITIES);
export type KbVisibility = z.infer<typeof kbVisibilitySchema>;

export const KB_SOURCE_TYPES = ['markdown', 'html', 'text', 'pdf'] as const;
export const kbSourceTypeSchema = z.enum(KB_SOURCE_TYPES);
export type KbSourceType = z.infer<typeof kbSourceTypeSchema>;

export const KB_INDEX_STATES = ['queued', 'processing', 'ready', 'failed'] as const;
export const kbIndexStateSchema = z.enum(KB_INDEX_STATES);
export type KbIndexState = z.infer<typeof kbIndexStateSchema>;

/** Hard limits shared by the API and the web app (ARCHITECTURE section 10). */
export const KB_LIMITS = {
  titleMax: 200,
  /**
   * Article markdown (and text extracted from an upload), in characters. 200 000 since the release
   * security sweep (RS-H2): a 500 000-character article cost about 2.8 MB stored (source, render,
   * versions, chunks and vectors) on a 512 MB Atlas M0.
   */
  articleBodyMax: 200_000,
  /** Uploaded file size in bytes (2 MiB). */
  uploadMaxBytes: 2 * 1024 * 1024,
  tagsMax: 20,
  tagMax: 40,
  collectionNameMax: 100,
  collectionDescriptionMax: 500,
  queryMax: 500,
  /** Chunks per workspace before ingestion is blocked (ADR-0011). */
  chunksPerWorkspace: 20_000,
} as const;

const tagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u, 'letters, digits, spaces, dot, dash, underscore')
  .max(KB_LIMITS.tagMax);
const tagsSchema = z
  .array(tagSchema)
  .max(KB_LIMITS.tagsMax)
  .transform((tags) => [...new Set(tags)]);

// ---------------------------------------------------------------------------------------------
// Collections

export const kbCollectionSchema = z.object({
  id: kbIdSchema,
  name: z.string(),
  description: z.string(),
  documentCount: z.number().int().min(0),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type KbCollection = z.infer<typeof kbCollectionSchema>;

export const kbCollectionListResponseSchema = z.object({
  collections: z.array(kbCollectionSchema),
});
export type KbCollectionListResponse = z.infer<typeof kbCollectionListResponseSchema>;

export const createKbCollectionRequestSchema = z.object({
  name: labelSchema(KB_LIMITS.collectionNameMax),
  description: z.string().trim().max(KB_LIMITS.collectionDescriptionMax).default(''),
});
export type CreateKbCollectionRequest = z.infer<typeof createKbCollectionRequestSchema>;

export const updateKbCollectionRequestSchema = z
  .object({
    name: labelSchema(KB_LIMITS.collectionNameMax).optional(),
    description: z.string().trim().max(KB_LIMITS.collectionDescriptionMax).optional(),
  })
  .refine((v) => v.name !== undefined || v.description !== undefined, {
    error: 'provide name and/or description',
  });
export type UpdateKbCollectionRequest = z.infer<typeof updateKbCollectionRequestSchema>;

export const kbCollectionParamsSchema = z.object({
  workspaceId: ulidSchema,
  collectionId: kbIdSchema,
});

// ---------------------------------------------------------------------------------------------
// Documents (articles written in the app, and uploaded files)

export const kbIndexStatusSchema = z.object({
  state: kbIndexStateSchema,
  /** Document version whose chunks are currently searchable (null before the first index). */
  indexedVersion: z.number().int().nullable(),
  chunkCount: z.number().int().min(0),
  embeddingModel: z.string().nullable(),
  /** Last failure, safe to show (never a stack trace). */
  error: z.string().nullable(),
  attempts: z.number().int().min(0),
  progress: z.object({ embedded: z.number().int(), total: z.number().int() }).nullable(),
  updatedAt: isoDateTimeSchema,
});
export type KbIndexStatus = z.infer<typeof kbIndexStatusSchema>;

export const kbFileInfoSchema = z.object({
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().min(0),
});

export const kbDocumentSummarySchema = z.object({
  id: kbIdSchema,
  kind: z.enum(['article', 'file']),
  title: z.string(),
  sourceType: kbSourceTypeSchema,
  status: kbDocumentStatusSchema,
  visibility: kbVisibilitySchema,
  collectionId: kbIdSchema.nullable(),
  tags: z.array(z.string()),
  /** Increments on every title/body change; send it back on update (optimistic concurrency). */
  version: z.number().int().min(1),
  contentHash: z.string(),
  authorId: ulidSchema.nullable(),
  updatedBy: ulidSchema.nullable(),
  file: kbFileInfoSchema.nullable(),
  index: kbIndexStatusSchema,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
  publishedAt: isoDateTimeSchema.nullable(),
});
export type KbDocumentSummary = z.infer<typeof kbDocumentSummarySchema>;

export const kbDocumentSchema = kbDocumentSummarySchema.extend({
  /** Safe markdown source: parsed as CommonMark, raw HTML removed, URL schemes allowlisted. */
  body: z.string(),
  /** Sanitised HTML render of `body` (allowlisted tags, attributes and URL schemes). */
  bodyHtml: z.string(),
});
export type KbDocument = z.infer<typeof kbDocumentSchema>;

export const kbDocumentResponseSchema = z.object({
  document: kbDocumentSchema,
  /** True when identical content already existed and that document is returned instead. */
  deduplicated: z.boolean(),
});
export type KbDocumentResponse = z.infer<typeof kbDocumentResponseSchema>;

export const kbDocumentListQuerySchema = z.object({
  collectionId: kbIdSchema.optional(),
  status: kbDocumentStatusSchema.optional(),
  visibility: kbVisibilitySchema.optional(),
  kind: z.enum(['article', 'file']).optional(),
  indexState: kbIndexStateSchema.optional(),
  tag: tagSchema.optional(),
  /** Return documents older than this id (ids are time-ordered). */
  before: kbIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type KbDocumentListQuery = z.infer<typeof kbDocumentListQuerySchema>;

export const kbDocumentListResponseSchema = z.object({
  documents: z.array(kbDocumentSummarySchema),
  /** Pass as `before` for the next page; null when there are no more documents. */
  nextBefore: kbIdSchema.nullable(),
});
export type KbDocumentListResponse = z.infer<typeof kbDocumentListResponseSchema>;

export const createKbArticleRequestSchema = z.object({
  title: labelSchema(KB_LIMITS.titleMax),
  body: z.string().max(KB_LIMITS.articleBodyMax),
  collectionId: kbIdSchema.nullable().default(null),
  status: kbDocumentStatusSchema.default('draft'),
  visibility: kbVisibilitySchema.default('internal'),
  tags: tagsSchema.default([]),
});
export type CreateKbArticleRequest = z.infer<typeof createKbArticleRequestSchema>;

/**
 * Article editor preview: unsaved markdown in, the same safe source and sanitised HTML the KB
 * would store out (nothing is persisted).
 */
export const previewKbMarkdownRequestSchema = z.object({
  markdown: z.string().max(KB_LIMITS.articleBodyMax),
});
export type PreviewKbMarkdownRequest = z.infer<typeof previewKbMarkdownRequestSchema>;

export const previewKbMarkdownResponseSchema = z.object({
  /** The sanitised markdown source as it would be stored. */
  body: z.string(),
  /** Sanitised HTML render (allowlisted tags, safe URL schemes only). */
  bodyHtml: z.string(),
});
export type PreviewKbMarkdownResponse = z.infer<typeof previewKbMarkdownResponseSchema>;

export const updateKbDocumentRequestSchema = z
  .object({
    /** The version the edit is based on; a newer stored version gives 409 VERSION_CONFLICT. */
    version: z.number().int().min(1),
    title: labelSchema(KB_LIMITS.titleMax).optional(),
    body: z.string().max(KB_LIMITS.articleBodyMax).optional(),
    collectionId: kbIdSchema.nullable().optional(),
    visibility: kbVisibilitySchema.optional(),
    tags: tagsSchema.optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.body !== undefined ||
      v.collectionId !== undefined ||
      v.visibility !== undefined ||
      v.tags !== undefined,
    { error: 'provide at least one field to change' },
  );
export type UpdateKbDocumentRequest = z.infer<typeof updateKbDocumentRequestSchema>;

/**
 * Text fields of the multipart upload (`file` is the binary part). Tags are comma separated
 * because multipart fields are strings.
 */
export const kbUploadFieldsSchema = z.object({
  title: labelSchema(KB_LIMITS.titleMax).optional(),
  collectionId: kbIdSchema.optional(),
  status: kbDocumentStatusSchema.default('draft'),
  visibility: kbVisibilitySchema.default('internal'),
  tags: z
    .string()
    .max(1_000)
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    )
    .pipe(tagsSchema),
});
export type KbUploadFields = z.infer<typeof kbUploadFieldsSchema>;

/** Accepted upload types (checked against the file name, the declared type and magic bytes). */
export const KB_UPLOAD_TYPES = {
  markdown: { extensions: ['.md', '.markdown'], mimeTypes: ['text/markdown', 'text/x-markdown'] },
  text: { extensions: ['.txt'], mimeTypes: ['text/plain'] },
  html: { extensions: ['.html', '.htm'], mimeTypes: ['text/html'] },
  pdf: { extensions: ['.pdf'], mimeTypes: ['application/pdf'] },
} as const satisfies Record<KbSourceType, { extensions: string[]; mimeTypes: string[] }>;

export const kbDocumentParamsSchema = z.object({
  workspaceId: ulidSchema,
  documentId: kbIdSchema,
});

export const kbDocumentVersionParamsSchema = z.object({
  workspaceId: ulidSchema,
  documentId: kbIdSchema,
  version: z.coerce.number().int().min(1),
});

export const kbDocumentVersionSummarySchema = z.object({
  version: z.number().int().min(1),
  title: z.string(),
  contentHash: z.string(),
  size: z.number().int().min(0),
  authorId: ulidSchema.nullable(),
  createdAt: isoDateTimeSchema,
});
export const kbDocumentVersionListResponseSchema = z.object({
  versions: z.array(kbDocumentVersionSummarySchema),
});
export type KbDocumentVersionListResponse = z.infer<typeof kbDocumentVersionListResponseSchema>;

export const kbDocumentVersionSchema = kbDocumentVersionSummarySchema.extend({ body: z.string() });
export type KbDocumentVersion = z.infer<typeof kbDocumentVersionSchema>;

export const kbChunkSchema = z.object({
  id: kbIdSchema,
  ord: z.number().int().min(0),
  headingPath: z.array(z.string()),
  anchor: z.string().nullable(),
  text: z.string(),
  tokenCount: z.number().int().min(0),
  docVersion: z.number().int().min(1),
  embeddingModel: z.string(),
});
export type KbChunk = z.infer<typeof kbChunkSchema>;

export const kbChunkListResponseSchema = z.object({
  indexedVersion: z.number().int().nullable(),
  chunks: z.array(kbChunkSchema),
});
export type KbChunkListResponse = z.infer<typeof kbChunkListResponseSchema>;

export const kbDocumentQueuedResponseSchema = z.object({
  queued: z.boolean(),
  document: kbDocumentSummarySchema,
});
export type KbDocumentQueuedResponse = z.infer<typeof kbDocumentQueuedResponseSchema>;

export const kbReindexRequestSchema = z.object({
  /** `stale`: documents not indexed with the current model/version, or failed. `all`: every document. */
  scope: z.enum(['stale', 'all']).default('stale'),
});
export type KbReindexRequest = z.infer<typeof kbReindexRequestSchema>;

export const kbReindexResponseSchema = z.object({ queued: z.number().int().min(0) });
export type KbReindexResponse = z.infer<typeof kbReindexResponseSchema>;

export const kbStatusResponseSchema = z.object({
  documents: z.object({
    total: z.number().int(),
    byIndexState: z.record(kbIndexStateSchema, z.number().int()),
  }),
  chunks: z.object({
    total: z.number().int(),
    limit: z.number().int(),
    /** Chunks embedded with another model; excluded from vector search until re-embedded. */
    stale: z.number().int(),
  }),
  embeddings: z.object({
    provider: z.string(),
    model: z.string(),
    dimensions: z.number().int(),
    circuit: z.enum(['closed', 'open', 'half-open']),
    /** Chunks embedded today by this workspace against its daily quota. */
    dailyQuota: z.object({ used: z.number().int(), limit: z.number().int() }),
  }),
});
export type KbStatusResponse = z.infer<typeof kbStatusResponseSchema>;

// ---------------------------------------------------------------------------------------------
// Search and retrieval

export const KB_SEARCH_MODES = ['hybrid', 'vector', 'text'] as const;
export const kbSearchModeSchema = z.enum(KB_SEARCH_MODES);
export type KbSearchMode = z.infer<typeof kbSearchModeSchema>;

const queryTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(KB_LIMITS.queryMax)
  .transform((s) => s.normalize('NFC'));

export const kbSearchQuerySchema = z.object({
  q: queryTextSchema,
  k: z.coerce.number().int().min(1).max(20).default(8),
  mode: kbSearchModeSchema.default('hybrid'),
  collectionId: kbIdSchema.optional(),
  visibility: kbVisibilitySchema.optional(),
  /** Drafts are only searchable by members who can manage the KB. */
  includeDrafts: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Cosine similarity floor (0..1); defaults to the tuned server value. */
  minScore: z.coerce.number().min(0).max(1).optional(),
});
export type KbSearchQuery = z.infer<typeof kbSearchQuerySchema>;

/** A retrieved passage with everything a UI or a drafted reply needs to cite it. */
export const kbCitationSchema = z.object({
  documentId: kbIdSchema,
  chunkId: kbIdSchema,
  title: z.string(),
  /** Plain-text excerpt (no markup), at most ~300 characters. */
  snippet: z.string(),
  /** Heading slug of the passage inside the document, e.g. `refund-window`. */
  anchor: z.string().nullable(),
  headingPath: z.array(z.string()),
  /** Fused rank score (reciprocal rank fusion); only comparable within one response. */
  score: z.number(),
  /** Cosine similarity of the passage to the query (null in text-only mode). */
  similarity: z.number().nullable(),
  docVersion: z.number().int(),
  sourceType: kbSourceTypeSchema,
  visibility: kbVisibilitySchema,
  collectionId: kbIdSchema.nullable(),
});
export type KbCitation = z.infer<typeof kbCitationSchema>;

export const kbSearchResponseSchema = z.object({
  results: z.array(kbCitationSchema),
  mode: kbSearchModeSchema,
  minScore: z.number(),
  /** True when vector search was unavailable (embedding provider down) and text search was used. */
  degraded: z.boolean(),
  tookMs: z.number(),
});
export type KbSearchResponse = z.infer<typeof kbSearchResponseSchema>;

export const kbSearchDebugRequestSchema = z.object({
  q: queryTextSchema,
  k: z.number().int().min(1).max(50).default(8),
  mode: kbSearchModeSchema.default('hybrid'),
  collectionId: kbIdSchema.optional(),
  visibility: kbVisibilitySchema.optional(),
  includeDrafts: z.boolean().default(true),
  minScore: z.number().min(0).max(1).optional(),
});
export type KbSearchDebugRequest = z.infer<typeof kbSearchDebugRequestSchema>;

export const kbSearchDebugResponseSchema = z.object({
  candidates: z.array(
    z.object({
      chunkId: kbIdSchema,
      documentId: kbIdSchema,
      title: z.string(),
      anchor: z.string().nullable(),
      vectorRank: z.number().int().nullable(),
      textRank: z.number().int().nullable(),
      similarity: z.number().nullable(),
      textScore: z.number().nullable(),
      fused: z.number(),
      kept: z.boolean(),
      dropReason: z.enum(['below_min_score', 'duplicate_source', 'beyond_k']).nullable(),
    }),
  ),
  results: z.array(kbCitationSchema),
  minScore: z.number(),
  degraded: z.boolean(),
  timings: z.object({
    embedMs: z.number(),
    vectorMs: z.number(),
    textMs: z.number(),
    totalMs: z.number(),
  }),
  index: z.object({
    model: z.string(),
    cachedChunks: z.number().int(),
    cachedBytes: z.number().int(),
    staleChunks: z.number().int(),
  }),
});
export type KbSearchDebugResponse = z.infer<typeof kbSearchDebugResponseSchema>;
