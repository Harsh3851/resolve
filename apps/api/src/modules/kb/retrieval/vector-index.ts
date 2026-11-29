import { Worker } from 'node:worker_threads';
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

export interface VectorLoader {
  generation(): Promise<number>;
  documents(): Promise<IndexedDocMeta[]>;
  vectors(
    docs: { id: string; version: number }[],
  ): Promise<{ id: string; documentId: string; embedding: Uint8Array }[]>;
}

export interface WorkspaceMatrix {
  workspaceId: string;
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
}

export interface VectorHit {
  row: number;
  chunkId: string;
  documentId: string;
  score: number;
}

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
  private readonly pending = new Map<
    number,
    { resolve: (r: SearchReply) => void; reject: (e: unknown) => void }
  >();

  constructor(private readonly size = 1) {}

  private worker(): Worker {
    if (this.workers.length === 0) {
      this.workers = Array.from({ length: Math.max(1, this.size) }, () => {
        const w = new Worker(SEARCH_WORKER, { eval: true });
        w.unref();
        w.on('message', (msg: SearchReply) => {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          p.resolve(msg);
        });
        const fail = (err: unknown) => {
          for (const [id, p] of this.pending) {
            p.reject(err instanceof Error ? err : new Error('search worker exited'));
            this.pending.delete(id);
          }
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
      this.pending.set(id, { resolve, reject });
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
    const entry = this.entries.get(workspaceId);
    if (entry?.generation === generation) {
      // LRU touch.
      this.entries.delete(workspaceId);
      this.entries.set(workspaceId, entry);
      return entry;
    }
    const inflight = this.refreshing.get(workspaceId);
    if (inflight) return inflight;
    const p = this.refresh(workspaceId, generation, entry, loader).finally(() => {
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
        if (meta.get(id)?.indexedVersion === d.indexedVersion) unchanged.add(id);
      }
      for (let r = 0; r < old.count; r++) {
        if (unchanged.has(old.rowDoc[r] ?? '')) keepRows.push(r);
      }
    }
    const changed = docs.filter((d) => !unchanged.has(d.id));
    const fresh =
      changed.length > 0
        ? await loader.vectors(changed.map((d) => ({ id: d.id, version: d.indexedVersion })))
        : [];
    const count = keepRows.length + fresh.length;
    const sab = new SharedArrayBuffer(Math.max(1, count) * dims * 4);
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
    for (const row of fresh) {
      if (row.embedding.byteLength !== dims * 4) continue; // dimension guard (never mix models)
      bytesView.set(row.embedding, r * dims * 4);
      chunkIds.push(row.id);
      rowDoc.push(row.documentId);
      r++;
    }
    const entry: WorkspaceMatrix = {
      workspaceId,
      generation,
      dims,
      count: r,
      matrix: matrix.subarray(0, r * dims),
      chunkIds,
      rowDoc,
      rowOf: new Map(chunkIds.map((id, i) => [id, i])),
      docs: meta,
      bytes: sab.byteLength + r * ROW_OVERHEAD,
    };
    this.store(entry);
    return entry;
  }

  private store(entry: WorkspaceMatrix): void {
    const previous = this.entries.get(entry.workspaceId);
    if (previous) {
      this.totalBytes -= previous.bytes;
      this.entries.delete(entry.workspaceId);
    }
    this.entries.set(entry.workspaceId, entry);
    this.totalBytes += entry.bytes;
    // Evict least recently used workspaces until under the cap (never the one just stored).
    for (const [ws, e] of this.entries) {
      if (this.totalBytes <= this.opts.maxBytes) break;
      if (ws === entry.workspaceId) continue;
      this.entries.delete(ws);
      this.totalBytes -= e.bytes;
    }
  }

  /** Drops a workspace's matrix (workspace deleted, tests). */
  evict(workspaceId: string): void {
    const e = this.entries.get(workspaceId);
    if (!e) return;
    this.entries.delete(workspaceId);
    this.totalBytes -= e.bytes;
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
