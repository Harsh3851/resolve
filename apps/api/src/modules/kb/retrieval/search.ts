import { performance } from 'node:perf_hooks';
import type {
  KbCitation,
  KbSearchDebugResponse,
  KbSearchMode,
  KbVisibility,
} from '@resolve/shared';
import { minimisePii } from '../../../infra/privacy/pii.js';
import { CircuitOpenError } from '../../../infra/resilience/circuit-breaker.js';
import {
  currentScope,
  runInTenant,
  TenantScopeError,
  type WorkspaceId,
} from '../../../infra/tenancy/context.js';
import { EmbeddingUnavailableError, type EmbeddingProvider } from '../embeddings/provider.js';
import type { KbRepository } from '../repository.js';
import { fuse, snippet, TEXT_WEIGHT, type Candidate } from './fusion.js';
import type { BruteForceVectorIndex, WorkspaceMatrix } from './vector-index.js';

/**
 * Hybrid retrieval (ARCHITECTURE section 10): vector top-N (cosine over the workspace matrix)
 * and Mongo `$text` top-N are fused by reciprocal rank fusion; candidates below the cosine
 * floor are dropped, then the best passage per document is kept up to k. Every query runs in
 * the caller's tenant scope and reads only that workspace's matrix and chunks.
 */

/**
 * Cosine floor, PROVISIONAL until the Phase 8 eval: chosen on the tune split of
 * apps/api/evals/retrieval (best balance of answerable recall@8 and unanswerable rejection).
 * Held-out test: answerable recall@8 0.938, 12/16 unanswerable rejected (5/8 hard negatives).
 */
export const DEFAULT_MIN_SCORE = 0.7;
/** Candidates taken from each list before fusion. */
export const CANDIDATE_POOL = 50;
/** Ticket text beyond this is not embedded (bge's 512-token window). */
const TICKET_QUERY_MAX_CHARS = 1_200;
/** Interactive query embedding budget before search degrades to text-only. */
export const QUERY_EMBED_BUDGET_MS = 1_500;
/** Mongo `$text` time budget (maxTimeMS); over it the lexical half is skipped. */
export const TEXT_TIME_BUDGET_MS = 500;

export interface SearchFilters {
  includeDrafts: boolean;
  /** Allowed visibilities (all when omitted). */
  visibilities?: readonly KbVisibility[];
  collectionId?: string;
}

export interface SearchRequest {
  query: string;
  k: number;
  mode: KbSearchMode;
  minScore?: number;
  filters: SearchFilters;
  /** Passages per document in the results (default 1: dedupe by source). */
  maxPerDocument?: number;
}

interface VectorOrTextHit {
  chunkId: string;
  documentId: string;
  score: number;
}

export type DebugCandidate = KbSearchDebugResponse['candidates'][number];

export interface SearchOutcome {
  results: KbCitation[];
  candidates: DebugCandidate[];
  mode: KbSearchMode;
  minScore: number;
  degraded: boolean;
  timings: { embedMs: number; vectorMs: number; textMs: number; totalMs: number };
  index: { model: string; cachedChunks: number; cachedBytes: number };
}

export interface TicketRetrieval {
  /** The PII-minimised text that was embedded and searched. */
  query: string;
  citations: KbCitation[];
  /** True when no passage cleared the similarity floor: the draft should ask a human. */
  noConfidentMatch: boolean;
  degraded: boolean;
}

function assertScope(ws: WorkspaceId): void {
  const scope = currentScope();
  if (scope?.kind !== 'tenant' || scope.workspaceId !== ws) {
    throw new TenantScopeError('KB search must run in the workspace tenant scope');
  }
}

export class KbSearchService {
  constructor(
    private readonly repo: KbRepository,
    private readonly embeddings: EmbeddingProvider,
    private readonly index: BruteForceVectorIndex,
    private readonly defaultMinScore = DEFAULT_MIN_SCORE,
    private readonly textWeight = TEXT_WEIGHT,
  ) {}

  /** The workspace's matrix (incrementally refreshed); exposed for status and tests. */
  matrix(ws: WorkspaceId): Promise<WorkspaceMatrix> {
    assertScope(ws);
    return this.index.matrix(ws, {
      model: this.embeddings.model,
      generation: () => this.repo.generation(ws),
      documents: () => this.repo.indexedDocuments(ws),
      countVectors: (docs) => this.repo.countChunkVectors(ws, docs, this.embeddings.model),
      eachVector: (docs, fn) => this.repo.eachChunkVector(ws, docs, this.embeddings.model, fn),
    });
  }

  async run(ws: WorkspaceId, req: SearchRequest): Promise<SearchOutcome> {
    assertScope(ws);
    const started = performance.now();
    const minScore = req.minScore ?? this.defaultMinScore;
    const pool = Math.max(CANDIDATE_POOL, req.k * 5);
    const m = await this.matrix(ws);
    // The matrix buffer is recycled after eviction; hold it for the whole run (vector scan and
    // the similarity of lexical-only hits both read it).
    this.index.pin(m);
    try {
      return await this.runOn(ws, m, req, started, minScore, pool);
    } finally {
      this.index.unpin(m);
    }
  }

  private async runOn(
    ws: WorkspaceId,
    m: WorkspaceMatrix,
    req: SearchRequest,
    started: number,
    minScore: number,
    pool: number,
  ): Promise<SearchOutcome> {
    const allowedDoc = (docId: string): boolean => {
      const d = m.docs.get(docId);
      if (!d) return false;
      if (!req.filters.includeDrafts && d.status !== 'published') return false;
      if (req.filters.visibilities && !req.filters.visibilities.includes(d.visibility))
        return false;
      if (req.filters.collectionId && d.collectionId !== req.filters.collectionId) return false;
      return true;
    };
    let mask: Uint8Array | undefined;
    if ([...m.docs.keys()].some((id) => !allowedDoc(id))) {
      mask = new Uint8Array(m.count);
      for (let r = 0; r < m.count; r++) mask[r] = allowedDoc(m.rowDoc[r] ?? '') ? 1 : 0;
    }

    const flags = { degraded: false };
    let embedMs = 0;
    let vectorMs = 0;
    let textMs = 0;
    let queryVector: Float32Array | undefined;

    const runText = async (): Promise<VectorOrTextHit[]> => {
      const t2 = performance.now();
      // Filters drop lexical hits after the query, so over-fetch when any filter is active
      // (review L6); the query has a time budget so it cannot hold the search hostage (M3).
      const filtered = mask !== undefined;
      const rows = await this.repo.textSearch(
        ws,
        req.query,
        filtered ? pool * 3 : pool,
        TEXT_TIME_BUDGET_MS,
      );
      textMs = performance.now() - t2;
      return rows
        .filter((r) => {
          const docId = String(r.documentId);
          return allowedDoc(docId) && m.docs.get(docId)?.indexedVersion === r.docVersion;
        })
        .map((r) => ({ chunkId: String(r._id), documentId: String(r.documentId), score: r.score }));
    };
    const runVector = async (): Promise<VectorOrTextHit[]> => {
      const t0 = performance.now();
      try {
        // Interactive budget (review L5): a slow provider degrades the search, it never stalls it.
        const [v] = await this.embeddings.embed([req.query], {
          purpose: 'query',
          signal: AbortSignal.timeout(QUERY_EMBED_BUDGET_MS),
        });
        queryVector = v;
      } catch (err) {
        const aborted =
          err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (!(
          err instanceof EmbeddingUnavailableError ||
          err instanceof CircuitOpenError ||
          aborted
        ))
          throw err;
        flags.degraded = true;
      }
      embedMs = performance.now() - t0;
      if (!queryVector) return [];
      const t1 = performance.now();
      const hits = await this.index.search(m, queryVector, pool, mask);
      vectorMs = performance.now() - t1;
      return hits;
    };

    // The two lists are independent: run them concurrently (latency = the slower one).
    const [vectorHits, textFirst] = await Promise.all([
      req.mode === 'text' ? Promise.resolve([]) : runVector(),
      req.mode === 'vector' ? Promise.resolve(null) : runText(),
    ]);
    // Vector mode falls back to text when the embedding provider is unavailable.
    const textHits = textFirst ?? (flags.degraded ? await runText() : []);
    const degraded = flags.degraded;

    const fused = fuse(vectorHits, textHits, { textWeight: this.textWeight });
    if (queryVector) {
      for (const c of fused) {
        if (c.similarity !== null) continue;
        const row = m.rowOf.get(c.chunkId);
        if (row !== undefined) c.similarity = this.index.similarity(m, row, queryVector);
      }
    }

    const maxPerDoc = req.maxPerDocument ?? 1;
    const perDoc = new Map<string, number>();
    const kept: Candidate[] = [];
    const decisions = new Map<string, DebugCandidate['dropReason']>();
    for (const c of fused) {
      // With a query vector, a candidate without a similarity (a lexical hit on chunks that have
      // no matrix row, e.g. a stale model) never passes the floor (review M6).
      if (queryVector && (c.similarity === null || c.similarity < minScore)) {
        decisions.set(c.chunkId, 'below_min_score');
        continue;
      }
      const n = perDoc.get(c.documentId) ?? 0;
      if (n >= maxPerDoc) {
        decisions.set(c.chunkId, 'duplicate_source');
        continue;
      }
      if (kept.length >= req.k) {
        decisions.set(c.chunkId, 'beyond_k');
        continue;
      }
      perDoc.set(c.documentId, n + 1);
      kept.push(c);
      decisions.set(c.chunkId, null);
    }

    const chunks = new Map(
      (
        await this.repo.getChunks(
          ws,
          kept.map((c) => c.chunkId),
        )
      ).map((c) => [String(c._id), c]),
    );
    const results: KbCitation[] = [];
    for (const c of kept) {
      const chunk = chunks.get(c.chunkId);
      const doc = m.docs.get(c.documentId);
      if (!chunk || !doc) continue; // deleted between ranking and loading
      results.push({
        documentId: c.documentId,
        chunkId: c.chunkId,
        title: doc.title,
        snippet: snippet(chunk.text),
        anchor: chunk.anchor,
        headingPath: chunk.headingPath,
        score: Number(c.fused.toFixed(6)),
        similarity: c.similarity === null ? null : Number(c.similarity.toFixed(4)),
        docVersion: chunk.docVersion,
        sourceType: doc.sourceType,
        visibility: doc.visibility,
        collectionId: doc.collectionId,
      });
    }

    return {
      results,
      candidates: fused.map((c) => ({
        chunkId: c.chunkId,
        documentId: c.documentId,
        title: m.docs.get(c.documentId)?.title ?? '',
        anchor: chunks.get(c.chunkId)?.anchor ?? null,
        vectorRank: c.vectorRank,
        textRank: c.textRank,
        similarity: c.similarity === null ? null : Number(c.similarity.toFixed(4)),
        textScore: c.textScore === null ? null : Number(c.textScore.toFixed(4)),
        fused: Number(c.fused.toFixed(6)),
        kept: decisions.get(c.chunkId) === null,
        dropReason: decisions.get(c.chunkId) ?? null,
      })),
      mode: req.mode,
      minScore,
      degraded,
      timings: {
        embedMs: round(embedMs),
        vectorMs: round(vectorMs),
        textMs: round(textMs),
        totalMs: round(performance.now() - started),
      },
      index: { model: this.embeddings.model, cachedChunks: m.count, cachedBytes: m.bytes },
    };
  }

  /**
   * Phase 5 entry point: KB passages for a ticket. The ticket text is PII-minimised before it
   * is embedded (ADR-0010), only published documents are searched, and customer-facing callers
   * (widget) only see public ones.
   */
  async retrieveForTicket(
    workspaceId: WorkspaceId,
    ticket: { subject?: string; text: string },
    opts: {
      audience?: 'agent' | 'customer';
      k?: number;
      maxPerDocument?: number;
      minScore?: number;
    } = {},
  ): Promise<TicketRetrieval> {
    // Bound the input BEFORE minimising (review H4), then cut to the query budget.
    const raw = [ticket.subject ?? '', ticket.text].filter(Boolean).join('\n\n');
    const masked = minimisePii(raw, TICKET_QUERY_MAX_CHARS * 4)
      .text.slice(0, TICKET_QUERY_MAX_CHARS)
      .trim();
    if (!masked) return { query: '', citations: [], noConfidentMatch: true, degraded: false };
    const outcome = await runInTenant({ workspaceId }, () =>
      this.run(workspaceId, {
        query: masked,
        k: opts.k ?? 8,
        mode: 'hybrid',
        filters: {
          includeDrafts: false,
          ...(opts.audience === 'customer' ? { visibilities: ['public'] as const } : {}),
        },
        maxPerDocument: opts.maxPerDocument ?? 2,
        ...(opts.minScore !== undefined ? { minScore: opts.minScore } : {}),
      }),
    );
    return {
      query: masked,
      citations: outcome.results,
      // Without similarities (provider down) nothing is a confident match: lexical hits are
      // returned for display, but a drafted answer must go to a human (review M6).
      noConfidentMatch: outcome.results.length === 0 || outcome.degraded,
      degraded: outcome.degraded,
    };
  }
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}
