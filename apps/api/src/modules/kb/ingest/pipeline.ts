import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import { scanPassage } from '../../ai/policy.js';
import { LeaseLostError, PermanentJobError, type RetryPolicy } from '../../../infra/jobs/queue.js';
import type { JobContext } from '../../../infra/jobs/runner.js';
import { OwnerStorageQuotaError, StorageQuotaError } from '../../../infra/storage/storage-quota.js';
import { currentScope, type WorkspaceId } from '../../../infra/tenancy/context.js';
import {
  bufferToVector,
  EmbeddingResponseError,
  vectorToBuffer,
  type EmbeddingProvider,
} from '../embeddings/provider.js';
import type { KbEventSink } from '../events.js';
import type { KbChunkDoc, KbRepository } from '../repository.js';
import { kbPlatformSystemRepository } from '../system-repository.js';
import { chunkDocument, DocumentTooLargeError, type ChunkingOptions } from './chunker.js';

/**
 * `kb.ingest` job (bulk class): chunk -> embed -> store -> flip, for one (document, version).
 *
 * Idempotent and safe to run twice: chunking is deterministic, vectors of unchanged chunks are
 * reused by hash (no provider call), the new version's chunks are written next to the live ones
 * and only an atomic "flip" (index.indexedVersion = version, only while the document is still
 * at that version) makes them searchable; the old version's chunks are deleted afterwards. A
 * superseded or deleted document makes the job a no-op that cleans up after itself. The lease
 * is re-checked before the flip, so a worker that lost its job cannot publish its result.
 */
export const KB_INGEST_JOB = 'kb.ingest';
export const KB_INGEST_MAX_ATTEMPTS = 5;
/**
 * Daily embedding caps (chunks per UTC day), below the Workers AI free allocation of 10 000
 * neurons/day (about 15 500 bge-small chunks), leaving room for interactive query embeddings:
 * per workspace, per owner account (so one account's workspaces cannot take the platform cap
 * together) and for the whole platform (release sweep RS-H2).
 */
export const DEFAULT_DAILY_EMBEDDING_QUOTA = 3_000;
export const DEFAULT_OWNER_DAILY_EMBEDDINGS = 4_000;
export const DEFAULT_PLATFORM_DAILY_EMBEDDINGS = 12_000;
export const KB_INGEST_RETRY: RetryPolicy = { baseMs: 5_000, capMs: 5 * 60_000 };
const EMBED_BATCH = 32;
const STORAGE_FULL =
  'This workspace has used its storage allowance; delete documents or verify the owner email, then re-index';
/** The owner account's aggregate (STORAGE_OWNER_QUOTA_EXCEEDED), not the workspace's. */
const OWNER_STORAGE_FULL =
  'The owner of this workspace has used the storage allowance shared by all their workspaces; delete documents in one of them, then re-index';

export interface IngestPayload {
  documentId: string;
  version: number;
  /** Re-index even when this version is already indexed with the current model. */
  force?: boolean;
}

export function ingestJobKey(documentId: string, version: number, requestSeq: number): string {
  return `${KB_INGEST_JOB}:${documentId}:v${String(version)}:r${String(requestSeq)}`;
}

/** A user-visible reason; internal errors are summarised, never leaked. */
function publicMessage(err: unknown): string {
  if (err instanceof PermanentJobError || err instanceof DocumentTooLargeError) return err.message;
  if (err instanceof Error && err.name.startsWith('Embedding')) return err.message;
  return 'Indexing failed; it will be retried';
}

export interface IngestDeps {
  repo: KbRepository;
  embeddings: EmbeddingProvider;
  events: KbEventSink;
  logger: Logger;
  maxChunksPerWorkspace: number;
  /** Chunks a workspace may embed per UTC day (default 3 000). */
  dailyEmbeddingQuota?: number;
  /** Chunks all the workspaces of one owner account may embed per UTC day (default 4 000). */
  ownerDailyEmbeddings?: number;
  /** Chunks all workspaces together may embed per UTC day (default 12 000). */
  platformDailyEmbeddings?: number;
  /** The account charged for a workspace (null: none known; the owner slice is then skipped). */
  ownerOf?: (ws: WorkspaceId) => Promise<string | null>;
  /** The connection holding the platform usage counter (kb/system-repository.ts). */
  connection: Connection;
  chunking?: ChunkingOptions;
  /** The time daily embedding units are charged at (tests). */
  now?: () => Date;
}

export function createIngestHandler(deps: IngestDeps) {
  const { repo, embeddings, events } = deps;

  return async function ingest(job: JobContext): Promise<void> {
    const scope = currentScope();
    if (scope?.kind !== 'tenant') throw new PermanentJobError('kb.ingest needs a workspace');
    const ws: WorkspaceId = scope.workspaceId;
    const payload = job.payload as Partial<IngestPayload>;
    if (typeof payload.documentId !== 'string' || typeof payload.version !== 'number') {
      throw new PermanentJobError('invalid kb.ingest payload');
    }
    const { documentId, version } = payload;
    const doc = await repo.findDocument(ws, documentId).catch(() => null);
    if (doc?.version !== version) return; // deleted or superseded by a newer version
    if (
      !payload.force &&
      doc.index.state === 'ready' &&
      doc.index.indexedVersion === version &&
      doc.index.embeddingModel === embeddings.model
    ) {
      return;
    }

    // Units this attempt took from the daily embedding counters. They are given back when the
    // attempt fails before its chunks are stored, so a retry charges them once, not once per
    // attempt (review M6); the provider calls of a failing job are bounded by its retries.
    const charged = { workspace: 0, owner: null as string | null, ownerUnits: 0, platform: 0 };
    // Units go back to the day they were taken from, even when the attempt ends after midnight.
    // Set again right before the first reservation (re-review 3: chunking and the storage check
    // can take a while, and a stale time would charge yesterday's counter).
    let reservedAt = deps.now?.() ?? new Date();
    let committed = false;
    const refundCharged = async () => {
      if (committed) return;
      committed = true;
      try {
        if (charged.workspace > 0) {
          await repo.refundEmbeddings(ws, charged.workspace, reservedAt);
        }
        if (charged.owner && charged.ownerUnits > 0) {
          await kbPlatformSystemRepository.refundOwnerEmbeddings(
            deps.connection,
            charged.owner,
            charged.ownerUnits,
            reservedAt,
          );
        }
        if (charged.platform > 0) {
          await kbPlatformSystemRepository.refundEmbeddings(
            deps.connection,
            charged.platform,
            reservedAt,
          );
        }
      } catch (err) {
        deps.logger.warn({ err, documentId }, 'embedding units not given back after a failure');
      }
    };

    try {
      await repo.setIndexIfVersion(ws, documentId, version, {
        state: 'processing',
        attempts: job.attempt,
        error: null,
        progress: null,
      });
      await events.publish(ws, {
        type: 'kb.document.changed',
        documentId,
        action: 'index_started',
        version,
        indexState: 'processing',
      });

      let chunks;
      try {
        chunks = chunkDocument({ title: doc.title, body: doc.body }, deps.chunking);
      } catch (err) {
        if (err instanceof DocumentTooLargeError) throw new PermanentJobError(err.message);
        throw err;
      }
      const others = await repo.countChunksExcept(ws, documentId);
      if (others + chunks.length > deps.maxChunksPerWorkspace) {
        throw new PermanentJobError(
          `Knowledge base limit reached: ${String(deps.maxChunksPerWorkspace)} chunks per workspace (this document needs ${String(chunks.length)}, ${String(others)} are in use). Delete documents or enable the Atlas vector index.`,
        );
      }

      const reuse = await repo.vectorsByHash(ws, documentId, embeddings.model);
      const vectors = new Map<string, Float32Array>();
      for (const c of chunks) {
        const existing = reuse.get(c.hash);
        if (existing?.byteLength === embeddings.dimensions * 4) {
          vectors.set(c.hash, bufferToVector(existing));
        }
      }
      const pending = [
        ...new Map(chunks.filter((c) => !vectors.has(c.hash)).map((c) => [c.hash, c])).values(),
      ];
      let embedded = chunks.length - pending.length;
      // Storage allowance (RS-H2): refuse before spending embeddings on chunks that could not be
      // stored. An estimate (text plus vector per chunk); the chunk write below reserves exactly.
      const storage = repo.storage;
      if (storage) {
        const estimate = chunks.reduce(
          (sum, c) =>
            sum + 2 * (c.text.length + c.context.length) + embeddings.dimensions * 4 + 300,
          0,
        );
        const usage = await storage.usage(ws);
        if (usage.usedBytes + estimate > usage.limitBytes) {
          throw new PermanentJobError(STORAGE_FULL);
        }
        // The owner's aggregate too: otherwise the embeddings are spent and the write refused.
        if (usage.owner && usage.owner.usedBytes + estimate > usage.owner.limitBytes) {
          throw new PermanentJobError(OWNER_STORAGE_FULL);
        }
      }
      // Per-workspace daily embedding quota (review M7): one tenant cannot burn the shared
      // provider budget. Reused vectors are free.
      const quota = deps.dailyEmbeddingQuota ?? DEFAULT_DAILY_EMBEDDING_QUOTA;
      reservedAt = deps.now?.() ?? new Date();
      if (
        pending.length > 0 &&
        !(await repo.reserveEmbeddings(ws, pending.length, quota, reservedAt))
      ) {
        throw new PermanentJobError(
          `Daily embedding quota reached (${String(quota)} chunks per workspace per day); re-index this document tomorrow`,
        );
      }
      charged.workspace = pending.length;
      // The owner account's slice: all its workspaces together, below the platform cap.
      const owner = pending.length > 0 ? ((await deps.ownerOf?.(ws)) ?? null) : null;
      const ownerCap = deps.ownerDailyEmbeddings ?? DEFAULT_OWNER_DAILY_EMBEDDINGS;
      if (
        owner &&
        !(await kbPlatformSystemRepository.reserveOwnerEmbeddings(
          deps.connection,
          owner,
          pending.length,
          ownerCap,
          reservedAt,
        ))
      ) {
        throw new PermanentJobError(
          `Daily embedding allowance of this workspace's owner reached (${String(ownerCap)} chunks per account per day across its workspaces); re-index this document tomorrow`,
        );
      }
      if (owner) {
        charged.owner = owner;
        charged.ownerUnits = pending.length;
      }
      const platformCap = deps.platformDailyEmbeddings ?? DEFAULT_PLATFORM_DAILY_EMBEDDINGS;
      if (
        pending.length > 0 &&
        !(await kbPlatformSystemRepository.reserveEmbeddings(
          deps.connection,
          pending.length,
          platformCap,
          reservedAt,
        ))
      ) {
        throw new PermanentJobError(
          'The platform reached its daily embedding allowance; re-index this document tomorrow',
        );
      }
      if (pending.length > 0) charged.platform = pending.length;
      for (let i = 0; i < pending.length; i += EMBED_BATCH) {
        job.signal.throwIfAborted();
        const batch = pending.slice(i, i + EMBED_BATCH);
        const out = await embeddings.embed(
          batch.map((c) => `${c.context}\n\n${c.text}`),
          { purpose: 'passage', signal: job.signal },
        );
        // Dimension/model guard at the storage boundary too: never store a vector that does
        // not have exactly the model's dimensions.
        if (out.length !== batch.length || out.some((v) => v.length !== embeddings.dimensions)) {
          throw new EmbeddingResponseError(
            `embedding provider returned vectors that are not ${String(embeddings.dimensions)}-dimensional`,
          );
        }
        batch.forEach((c, j) => {
          const v = out[j];
          if (v) vectors.set(c.hash, v);
        });
        embedded += batch.length;
        await repo.setIndexIfVersion(ws, documentId, version, {
          progress: { embedded, total: chunks.length },
        });
      }

      const now = new Date();
      const rows: Omit<KbChunkDoc, '_id' | 'workspaceId' | 'documentId' | 'docVersion'>[] =
        chunks.map((c) => {
          const v = vectors.get(c.hash);
          if (!v) throw new Error('missing vector for chunk');
          return {
            ord: c.ord,
            headingPath: c.headingPath,
            anchor: c.anchor,
            context: c.context,
            text: c.text,
            tokenCount: c.tokenCount,
            hash: c.hash,
            // Indirect prompt-injection scan (Phase 5 review H1): drafts never offer these.
            suspicious: scanPassage(`${c.context}\n${c.text}`).suspicious,
            embedding: vectorToBuffer(v),
            embeddingModel: embeddings.model,
            dims: embeddings.dimensions,
            createdAt: now,
          };
        });
      job.signal.throwIfAborted();
      try {
        await repo.replaceVersionChunks(ws, documentId, version, rows);
      } catch (err) {
        // A full workspace or owner allowance is permanent for this job; a full platform (503)
        // is retried.
        if (err instanceof OwnerStorageQuotaError) throw new PermanentJobError(OWNER_STORAGE_FULL);
        if (err instanceof StorageQuotaError) throw new PermanentJobError(STORAGE_FULL);
        throw err;
      }
      const stored = await repo.countVersionChunks(ws, documentId, version);
      if (stored !== rows.length) {
        throw new Error(`stored ${String(stored)} of ${String(rows.length)} chunks; retrying`);
      }
      // Stored: the units are spent for good, whatever happens to the flip below.
      committed = true;

      // Fencing: only the lease holder may make its result live, checked inside the flip
      // transaction (a reclaim of the job conflicts with it).
      const flipped = await repo.transaction(async (session) => {
        await job.assertLease(session);
        const updated = await repo.setIndexIfVersion(
          ws,
          documentId,
          version,
          {
            state: 'ready',
            indexedVersion: version,
            chunkCount: rows.length,
            embeddingModel: embeddings.model,
            error: null,
            progress: null,
            attempts: job.attempt,
          },
          session,
          { bumpIndexSeq: true },
        );
        if (!updated) return false;
        await repo.bumpGeneration(ws, session);
        await events.publish(
          ws,
          {
            type: 'kb.document.changed',
            documentId,
            action: 'indexed',
            version,
            indexState: 'ready',
          },
          session,
        );
        return true;
      });
      if (!flipped) {
        // Edited or deleted meanwhile. This version's chunks are removed only when they are not
        // the live ones: a forced re-index of the live version that loses the race to an edit
        // must not delete what search is serving (review M1).
        await repo.transaction(async (session) => {
          const current = await repo.findDocument(ws, documentId, session);
          if (current?.index.indexedVersion !== version) {
            await repo.deleteVersionChunks(ws, documentId, version, session);
          }
        });
        return;
      }
      await repo.deleteChunksExceptVersion(ws, documentId, version);
      deps.logger.debug(
        { documentId, version, chunks: rows.length, embedded: pending.length },
        'kb document indexed',
      );
    } catch (err) {
      await refundCharged();
      if (err instanceof LeaseLostError || job.signal.aborted) throw err;
      const permanent = err instanceof PermanentJobError;
      const final = permanent || job.finalAttempt;
      await repo
        .setIndexIfVersion(ws, documentId, version, {
          state: final ? 'failed' : 'queued',
          error: publicMessage(err),
          attempts: job.attempt,
          progress: null,
        })
        .catch(() => null);
      if (final) {
        await events
          .publish(ws, {
            type: 'kb.document.changed',
            documentId,
            action: 'index_failed',
            version,
            indexState: 'failed',
          })
          .catch(() => undefined);
      }
      throw err;
    }
  };
}
