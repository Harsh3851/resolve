import { Worker } from 'node:worker_threads';
import { Semaphore } from '../../../infra/security/semaphore.js';
import type { IndexedDocMeta } from '../repository.js';

/**
 * Workspace-prefiltered brute-force vector search (ADR-0011).
 *
 * Each workspace's searchable vectors live in ONE Float32Array matrix on a SharedArrayBuffer
 * (row r = chunk r, 384 float32 values, L2-normalised so cosine = dot product). A search hands
 * the shared buffer to a worker thread (zero copy), which scans every row and keeps the top k,
 * so the event loop never runs the O(n x d) loop. Matrices are kept in an LRU bounded by bytes
 * (64 MB in production) and refreshed incrementally: a generation counter per workspace says
 * when something changed, and only documents whose indexed version changed are re-read.
 *
 * Isolation: entries are keyed by workspace and the loader only ever reads the current tenant's
 * rows, so a matrix can never contain another workspace's chunks.
 */

export interface VectorRow {
  id: string;
  documentId: string;
  embedding: Uint8Array;
}

export interface VectorLoader {
  /** Embedding model whose vectors this matrix holds (part of the cache key, review H2). */
  model: string;
  generation(): Promise<number>;
  documents(): Promise<IndexedDocMeta[]>;
  /** Number of rows `eachVector` will yield (sizes the shared matrix up front). */
  countVectors(docs: { id: string; version: number }[]): Promise<number>;
  /**
   * Streams the rows of the given (document, version) pairs (review M4: rows are copied into
   * the matrix as they arrive, never materialised as one large array first).
   */
  eachVector(docs: { id: string; version: number }[], fn: (row: VectorRow) => void): Promise<void>;
}

/** Adapts an in-memory row source to the streaming loader interface (tests, benchmarks). */
export function rowsLoader(
  fetch: (docs: { id: string; version: number }[]) => Promise<VectorRow[]>,
): Pick<VectorLoader, 'countVectors' | 'eachVector'> {
  // count and each are called with the same list: fetch it once.
  let last: { docs: unknown; rows: Promise<VectorRow[]> } | undefined;
  const get = (docs: { id: string; version: number }[]) => {
    if (last?.docs !== docs) last = { docs, rows: fetch(docs) };
    return last.rows;
  };
  return {
    countVectors: async (docs) => (await get(docs)).length,
    eachVector: async (docs, fn) => {
      for (const row of await get(docs)) fn(row);
    },
  };
}

export interface WorkspaceMatrix {
  workspaceId: string;
  model: string;
  generation: number;
  dims: number;
  count: number;
  matrix: Float32Array;
  chunkIds: string[];
  /** Document id per row. */
  rowDoc: string[];
  rowOf: Map<string, number>;
  /** Searchable documents and the version their rows belong to. */
  docs: Map<string, IndexedDocMeta>;
  bytes: number;
  /** Searches currently reading this matrix (its buffer is recycled only at 0). */
  pins: number;
  /** Evicted or replaced; the buffer goes back to the spare pool once unpinned. */
  retired: boolean;
}

export interface VectorHit {
  row: number;
  chunkId: string;
  documentId: string;
  score: number;
}

const coldLoads = new Semaphore(1);

/** Bytes accounted per row besides the vector (ids, references). */
const ROW_OVERHEAD = 120;

// Worker: top-k dot products over a shared matrix. Plain CommonJS (eval worker).
const SEARCH_WORKER = String.raw`
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (m) => {
  const { id, sab, count, dims, query, k, mask } = m;
  const mat = new Float32Array(sab, 0, count * dims);
  const kk = Math.min(k, count);
  const idx = new Int32Array(kk).fill(-1);
  const sc = new Float32Array(kk).fill(-Infinity);
  let size = 0;
  let minPos = 0;
  for (let r = 0; r < count; r++) {
    if (mask && mask[r] === 0) continue;
    const off = r * dims;
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
    let d = 0;
    for (; d + 3 < dims; d += 4) {
      s0 += mat[off + d] * query[d];
      s1 += mat[off + d + 1] * query[d + 1];
      s2 += mat[off + d + 2] * query[d + 2];
      s3 += mat[off + d + 3] * query[d + 3];
    }
    let s = s0 + s1 + s2 + s3;
    for (; d < dims; d++) s += mat[off + d] * query[d];
    if (size < kk) {
      idx[size] = r; sc[size] = s; size++;
      if (size === kk) { minPos = 0; for (let i = 1; i < kk; i++) if (sc[i] < sc[minPos]) minPos = i; }
    } else if (s > sc[minPos]) {
      idx[minPos] = r; sc[minPos] = s;
      minPos = 0; for (let i = 1; i < kk; i++) if (sc[i] < sc[minPos]) minPos = i;
    }
  }
  const order = Array.from({ length: size }, (_, i) => i).sort((a, b) => sc[b] - sc[a]);
  const outIdx = new Int32Array(size);
  const outSc = new Float32Array(size);
  order.forEach((o, i) => { outIdx[i] = idx[o]; outSc[i] = sc[o]; });
  parentPort.postMessage({ id, idx: outIdx, scores: outSc }, [outIdx.buffer, outSc.buffer]);
});
`;

interface SearchReply {
  id: number;
  idx: Int32Array;
  scores: Float32Array;
}

/** A small pool of search workers (round robin). */
export class SearchWorkerPool {
  private workers: Worker[] = [];
  private next = 0;
  private seq = 0;
  /** Pending requests per worker: a crashed worker fails only its own requests (review L5). */
  private readonly pending = new Map<
    Worker,
    Map<number, { resolve: (r: SearchReply) => void; reject: (e: unknown) => void }>
  >();

  constructor(private readonly size = 1) {}

  private worker(): Worker {
    if (this.workers.length === 0) {
      this.workers = Array.from({ length: Math.max(1, this.size) }, () => {
        const w = new Worker(SEARCH_WORKER, { eval: true });
        w.unref();
        const mine = new Map<
          number,
          { resolve: (r: SearchReply) => void; reject: (e: unknown) => void }
        >();
        this.pending.set(w, mine);
        w.on('message', (msg: SearchReply) => {
          const p = mine.get(msg.id);
          if (!p) return;
          mine.delete(msg.id);
          p.resolve(msg);
        });
        const fail = (err: unknown) => {
          for (const p of mine.values()) {
            p.reject(err instanceof Error ? err : new Error('search worker exited'));
          }
          mine.clear();
          this.pending.delete(w);
          this.workers = this.workers.filter((x) => x !== w);
        };
        w.on('error', fail);
        w.on('exit', fail);
        return w;
      });
    }
    const w = this.workers[this.next++ % this.workers.length];
    if (!w) throw new Error('no search worker');
    return w;
  }

  topK(
    m: Pick<WorkspaceMatrix, 'matrix' | 'count' | 'dims'>,
    query: Float32Array,
    k: number,
    mask?: Uint8Array,
  ): Promise<SearchReply> {
    if (m.count === 0 || k <= 0) {
      return Promise.resolve({ id: 0, idx: new Int32Array(0), scores: new Float32Array(0) });
    }
    if (!(m.matrix.buffer instanceof SharedArrayBuffer)) {
      throw new Error('vector matrix must be backed by a SharedArrayBuffer');
    }
    const id = ++this.seq;
    const w = this.worker();
    return new Promise<SearchReply>((resolve, reject) => {
      this.pending.get(w)?.set(id, { resolve, reject });
      w.postMessage({ id, sab: m.matrix.buffer, count: m.count, dims: m.dims, query, k, mask });
    });
  }

  async close(): Promise<void> {
    const ws = this.workers;
    this.workers = [];
    await Promise.all(ws.map((w) => w.terminate()));
  }
}

export class VectorIndexLimitError extends Error {}

/**
 * Byte-capped LRU of workspace matrices with incremental refresh, plus the worker pool.
 */
export class BruteForceVectorIndex {
  private readonly entries = new Map<string, WorkspaceMatrix>();
  private readonly refreshing = new Map<string, Promise<WorkspaceMatrix>>();
  private totalBytes = 0;
  private readonly pool: SearchWorkerPool;
  /**
   * Buffers of retired matrices, reused by the next cold load (review M4): shared buffers are
   * external memory that V8 frees late, so allocating a fresh 30 MiB buffer per cold load under
   * churn grew RSS far past the cap. At most one spare is kept.
   */
  private spare: SharedArrayBuffer | undefined;

  constructor(private readonly opts: { maxBytes: number; dims: number; workers?: number }) {
    this.pool = new SearchWorkerPool(opts.workers ?? 1);
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  has(workspaceId: string): boolean {
    return this.entries.has(workspaceId);
  }

  /** The workspace's current matrix (refreshed when its generation moved). */
  async matrix(workspaceId: string, loader: VectorLoader): Promise<WorkspaceMatrix> {
    const generation = await loader.generation();
    const found = this.entries.get(workspaceId);
    // A matrix of another model is never reused, not even partly (review H2).
    const entry = found?.model === loader.model ? found : undefined;
    if (entry?.generation === generation) {
      // LRU touch.
      this.entries.delete(workspaceId);
      this.entries.set(workspaceId, entry);
      return entry;
    }
    const inflight = this.refreshing.get(workspaceId);
    if (inflight) return inflight;
    // Cold loads hold the Mongo buffers and the new matrix at once: one at a time (review M4).
    const p = coldLoads
      .run(() => this.refresh(workspaceId, generation, entry, loader))
      .finally(() => {
        this.refreshing.delete(workspaceId);
      });
    this.refreshing.set(workspaceId, p);
    return p;
  }

  private async refresh(
    workspaceId: string,
    generation: number,
    old: WorkspaceMatrix | undefined,
    loader: VectorLoader,
  ): Promise<WorkspaceMatrix> {
    const dims = this.opts.dims;
    const docs = await loader.documents();
    const meta = new Map(docs.map((d) => [d.id, d]));
    // Rows of documents whose indexed version is unchanged are copied from the old matrix.
    const keepRows: number[] = [];
    const unchanged = new Set<string>();
    if (old) {
      for (const [id, d] of old.docs) {
        const now = meta.get(id);
        // Same version AND same flip AND same model: a same-version re-index (backfill) bumps
        // indexSeq, so its new vectors are always reloaded (review H2).
        if (
          now?.indexedVersion === d.indexedVersion &&
          now.indexSeq === d.indexSeq &&
          now.embeddingModel === d.embeddingModel
        ) {
          unchanged.add(id);
        }
      }
      for (let r = 0; r < old.count; r++) {
        if (unchanged.has(old.rowDoc[r] ?? '')) keepRows.push(r);
      }
    }
    const changed = docs.filter((d) => !unchanged.has(d.id));
    const wanted = changed.map((d) => ({ id: d.id, version: d.indexedVersion }));
    const freshCount = wanted.length > 0 ? await loader.countVectors(wanted) : 0;
    const count = keepRows.length + freshCount;
    const sab = this.acquire(Math.max(1, count) * dims * 4, workspaceId);
    const matrix = new Float32Array(sab, 0, count * dims);
    const bytesView = new Uint8Array(sab);
    const chunkIds: string[] = [];
    const rowDoc: string[] = [];
    let r = 0;
    if (old) {
      for (const oldRow of keepRows) {
        matrix.set(old.matrix.subarray(oldRow * dims, (oldRow + 1) * dims), r * dims);
        chunkIds.push(old.chunkIds[oldRow] ?? '');
        rowDoc.push(old.rowDoc[oldRow] ?? '');
        r++;
      }
    }
    if (wanted.length > 0) {
      await loader.eachVector(wanted, (row) => {
        if (r >= count) return; // rows written after the count: picked up by the next refresh
        if (row.embedding.byteLength !== dims * 4) return; // dimension guard (never mix models)
        bytesView.set(row.embedding, r * dims * 4);
        chunkIds.push(row.id);
        rowDoc.push(row.documentId);
        r++;
      });
    }
    const entry: WorkspaceMatrix = {
      workspaceId,
      model: loader.model,
      generation,
      dims,
      count: r,
      matrix: matrix.subarray(0, r * dims),
      chunkIds,
      rowDoc,
      rowOf: new Map(chunkIds.map((id, i) => [id, i])),
      docs: meta,
      bytes: sab.byteLength + r * ROW_OVERHEAD,
      pins: 0,
      retired: false,
    };
    this.store(entry);
    return entry;
  }

  /** A buffer for a new matrix: the spare when it fits, after evicting LRU entries if needed. */
  private acquire(bytes: number, refreshing: string): SharedArrayBuffer {
    const fits = (b: SharedArrayBuffer | undefined) =>
      b !== undefined && b.byteLength >= bytes && b.byteLength <= bytes * 1.5 + 1024 * 1024;
    // Make room first, so evicted buffers can be reused for this load.
    for (const [ws, e] of this.entries) {
      if (this.totalBytes + bytes <= this.opts.maxBytes) break;
      if (ws === refreshing) continue; // still needed to copy unchanged rows
      this.drop(ws, e);
    }
    const b = this.spare;
    if (b && fits(b)) {
      this.spare = undefined;
      new Uint8Array(b).fill(0); // no rows of the previous workspace survive in the buffer
      return b;
    }
    return new SharedArrayBuffer(bytes);
  }

  private drop(ws: string, e: WorkspaceMatrix): void {
    this.entries.delete(ws);
    this.totalBytes -= e.bytes;
    this.retire(e);
  }

  private retire(e: WorkspaceMatrix): void {
    e.retired = true;
    if (e.pins > 0) return;
    const b = e.matrix.buffer;
    if (b instanceof SharedArrayBuffer && (!this.spare || b.byteLength > this.spare.byteLength)) {
      this.spare = b;
    }
  }

  /** Keeps a matrix's buffer from being recycled while a search reads it. */
  pin(m: WorkspaceMatrix): void {
    m.pins++;
  }

  unpin(m: WorkspaceMatrix): void {
    m.pins = Math.max(0, m.pins - 1);
    if (m.retired && m.pins === 0) this.retire(m);
  }

  private store(entry: WorkspaceMatrix): void {
    const previous = this.entries.get(entry.workspaceId);
    if (previous) {
      this.totalBytes -= previous.bytes;
      this.entries.delete(entry.workspaceId);
      this.retire(previous);
    }
    this.entries.set(entry.workspaceId, entry);
    this.totalBytes += entry.bytes;
    // Evict least recently used workspaces until under the cap (never the one just stored).
    for (const [ws, e] of this.entries) {
      if (this.totalBytes <= this.opts.maxBytes) break;
      if (ws === entry.workspaceId) continue;
      this.drop(ws, e);
    }
  }

  /** Drops a workspace's matrix (workspace deleted, tests). */
  evict(workspaceId: string): void {
    const e = this.entries.get(workspaceId);
    if (!e) return;
    this.drop(workspaceId, e);
  }

  /** Top-k rows by cosine similarity among rows allowed by `mask`. */
  async search(
    m: WorkspaceMatrix,
    query: Float32Array,
    k: number,
    mask?: Uint8Array,
  ): Promise<VectorHit[]> {
    if (query.length !== m.dims) throw new Error('query dimension mismatch');
    const res = await this.pool.topK(m, query, k, mask);
    const hits: VectorHit[] = [];
    for (let i = 0; i < res.idx.length; i++) {
      const row = res.idx[i] ?? -1;
      if (row < 0) continue;
      hits.push({
        row,
        chunkId: m.chunkIds[row] ?? '',
        documentId: m.rowDoc[row] ?? '',
        score: res.scores[i] ?? 0,
      });
    }
    return hits;
  }

  /** Cosine similarity of one row (text-only candidates in hybrid fusion). */
  similarity(m: WorkspaceMatrix, row: number, query: Float32Array): number {
    let s = 0;
    const off = row * m.dims;
    for (let d = 0; d < m.dims; d++) s += (m.matrix[off + d] ?? 0) * (query[d] ?? 0);
    return s;
  }

  async close(): Promise<void> {
    await this.pool.close();
    this.entries.clear();
    this.totalBytes = 0;
  }
}
