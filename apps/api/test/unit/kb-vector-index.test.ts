import { afterAll, describe, expect, it } from 'vitest';
import type { IndexedDocMeta } from '../../src/modules/kb/repository.js';
import { fuse, snippet } from '../../src/modules/kb/retrieval/fusion.js';
import {
  BruteForceVectorIndex,
  rowsLoader,
  type VectorLoader,
} from '../../src/modules/kb/retrieval/vector-index.js';

const DIMS = 384;

/** Deterministic pseudo-random unit vectors. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

function unit(r: () => number): Float32Array {
  const v = new Float32Array(DIMS);
  let n = 0;
  for (let i = 0; i < DIMS; i++) {
    v[i] = r();
    n += (v[i] ?? 0) ** 2;
  }
  const inv = 1 / Math.sqrt(n);
  for (let i = 0; i < DIMS; i++) v[i] = (v[i] ?? 0) * inv;
  return v;
}

const bytes = (v: Float32Array) => new Uint8Array(v.buffer.slice(0));

interface FakeDoc {
  meta: IndexedDocMeta;
  chunks: { id: string; v: Float32Array }[];
}

/** In-memory loader that records which documents it was asked for. */
function fakeLoader(
  docs: FakeDoc[],
  state: { generation: number; requested: string[][] },
): VectorLoader {
  return {
    model: 'm',
    generation: () => Promise.resolve(state.generation),
    documents: () => Promise.resolve(docs.map((d) => d.meta)),
    ...rowsLoader((wanted) => {
      state.requested.push(wanted.map((w) => w.id));
      return Promise.resolve(
        docs
          .filter((d) =>
            wanted.some((w) => w.id === d.meta.id && w.version === d.meta.indexedVersion),
          )
          .flatMap((d) =>
            d.chunks.map((c) => ({ id: c.id, documentId: d.meta.id, embedding: bytes(c.v) })),
          ),
      );
    }),
  };
}

function makeDocs(count: number, chunksPerDoc: number, seed: number, prefix = 'd'): FakeDoc[] {
  const r = rng(seed);
  return Array.from({ length: count }, (_, i) => ({
    meta: {
      id: `${prefix}${String(i)}`,
      indexedVersion: 1,
      indexSeq: 1,
      embeddingModel: 'm',
      title: `Doc ${String(i)}`,
      status: i % 2 === 0 ? 'published' : 'draft',
      visibility: 'internal',
      collectionId: null,
      sourceType: 'markdown',
    },
    chunks: Array.from({ length: chunksPerDoc }, (_, j) => ({
      id: `${prefix}${String(i)}-c${String(j)}`,
      v: unit(r),
    })),
  }));
}

const indexes: BruteForceVectorIndex[] = [];
const newIndex = (maxBytes = 64 * 1024 * 1024) => {
  const idx = new BruteForceVectorIndex({ maxBytes, dims: DIMS });
  indexes.push(idx);
  return idx;
};

afterAll(async () => {
  await Promise.all(indexes.map((i) => i.close()));
});

describe('BruteForceVectorIndex', () => {
  it('returns the exact top-k by cosine (matches a reference scan) and honours the mask', async () => {
    const docs = makeDocs(50, 4, 1);
    const state = { generation: 1, requested: [] as string[][] };
    const idx = newIndex();
    const m = await idx.matrix('ws1', fakeLoader(docs, state));
    expect(m.count).toBe(200);
    expect(m.matrix.buffer).toBeInstanceOf(SharedArrayBuffer);
    const q = unit(rng(99));
    const reference = docs
      .flatMap((d) => d.chunks)
      .map((c) => ({ id: c.id, s: c.v.reduce((acc, x, i) => acc + x * (q[i] ?? 0), 0) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 10);
    const hits = await idx.search(m, q, 10);
    expect(hits.map((h) => h.chunkId)).toEqual(reference.map((r) => r.id));
    hits.forEach((h, i) => {
      expect(h.score).toBeCloseTo(reference[i]?.s ?? 0, 4);
    });
    expect(idx.similarity(m, hits[0]?.row ?? 0, q)).toBeCloseTo(hits[0]?.score ?? 0, 5);

    const mask = new Uint8Array(m.count).map((_, r) =>
      m.docs.get(m.rowDoc[r] ?? '')?.status === 'published' ? 1 : 0,
    );
    const masked = await idx.search(m, q, 10, mask);
    expect(masked.every((h) => m.docs.get(h.documentId)?.status === 'published')).toBe(true);
  });

  it('refreshes incrementally: only documents whose indexed version changed are reloaded', async () => {
    const docs = makeDocs(20, 3, 2);
    const state = { generation: 1, requested: [] as string[][] };
    const idx = newIndex();
    const loader = fakeLoader(docs, state);
    await idx.matrix('ws', loader);
    expect(state.requested[0]).toHaveLength(20);
    // Same generation: served from cache, no reload at all.
    await idx.matrix('ws', loader);
    expect(state.requested).toHaveLength(1);
    // One document re-indexed (v2) and one deleted.
    const changed = docs[3];
    if (!changed) throw new Error('fixture');
    changed.meta = { ...changed.meta, indexedVersion: 2, indexSeq: 2 };
    changed.chunks = [{ id: 'd3-new', v: unit(rng(7)) }];
    docs.splice(5, 1);
    state.generation = 2;
    const m = await idx.matrix('ws', loader);
    expect(state.requested[1]).toEqual(['d3']);
    expect(m.count).toBe(19 * 3 - 3 + 1);
    expect(m.chunkIds).toContain('d3-new');
    expect(m.chunkIds).not.toContain('d3-c0');
    expect(m.rowDoc).not.toContain('d5');
    // Metadata-only change (publish): no vectors reloaded.
    const first = docs[0];
    if (!first) throw new Error('fixture');
    first.meta = { ...first.meta, status: 'draft' };
    state.generation = 3;
    const m3 = await idx.matrix('ws', loader);
    expect(state.requested).toHaveLength(2);
    expect(m3.docs.get('d0')?.status).toBe('draft');
  });

  it('a same-version re-index (backfill) reloads the document; another model rebuilds the matrix (H2)', async () => {
    const docs = makeDocs(3, 2, 9);
    const state = { generation: 1, requested: [] as string[][] };
    const idx = newIndex();
    const loader = fakeLoader(docs, state);
    await idx.matrix('ws', loader);
    // Re-embedded at the same version: indexSeq moves, the vectors must be re-read.
    const d1 = docs[1];
    if (!d1) throw new Error('fixture');
    d1.meta = { ...d1.meta, indexSeq: 2, embeddingModel: 'm' };
    d1.chunks = [{ id: 'd1-reembedded', v: unit(rng(3)) }];
    state.generation = 2;
    const m = await idx.matrix('ws', loader);
    expect(state.requested.at(-1)).toEqual(['d1']);
    expect(m.chunkIds).toContain('d1-reembedded');
    expect(m.chunkIds).not.toContain('d1-c0');
    // The provider's model changed: nothing of the old matrix is reused.
    const m2 = await idx.matrix('ws', { ...loader, model: 'other' });
    expect(m2.model).toBe('other');
    expect(state.requested.at(-1)).toHaveLength(3);
  });

  it('skips vectors whose byte length is not 384 float32 (never mixes models)', async () => {
    const docs = makeDocs(2, 1, 3);
    const loader: VectorLoader = {
      ...fakeLoader(docs, { generation: 1, requested: [] }),
      ...rowsLoader(() =>
        Promise.resolve([
          { id: 'ok', documentId: 'd0', embedding: bytes(unit(rng(1))) },
          { id: 'bad', documentId: 'd1', embedding: new Uint8Array(768 * 4) },
        ]),
      ),
    };
    const m = await newIndex().matrix('ws', loader);
    expect(m.chunkIds).toEqual(['ok']);
  });

  it('keeps workspaces apart and evicts least recently used ones at the byte cap', async () => {
    const perWs = 500 * DIMS * 4;
    const idx = newIndex(Math.floor(perWs * 2.5));
    const loaders = ['a', 'b', 'c'].map((p, i) =>
      fakeLoader(makeDocs(100, 5, 10 + i, p), { generation: 1, requested: [] }),
    );
    const [la, lb, lc] = loaders as [VectorLoader, VectorLoader, VectorLoader];
    const ma = await idx.matrix('A', la);
    await idx.matrix('B', lb);
    await idx.matrix('A', la); // touch A: B becomes least recently used
    await idx.matrix('C', lc);
    expect(idx.has('A')).toBe(true);
    expect(idx.has('B')).toBe(false);
    expect(idx.has('C')).toBe(true);
    expect(idx.bytes).toBeLessThanOrEqual(perWs * 2.5);
    expect(ma.chunkIds.every((id) => id.startsWith('a'))).toBe(true);
  });

  it('recycles evicted matrix buffers under churn instead of allocating new ones (M4)', async () => {
    const perWs = 300 * DIMS * 4;
    const idx = newIndex(Math.floor(perWs * 1.2)); // room for one workspace
    const loaders = ['a', 'b', 'c'].map((p, i) =>
      fakeLoader(makeDocs(60, 5, 30 + i, p), { generation: 1, requested: [] }),
    );
    const buffers = new Set<ArrayBufferLike>();
    for (let round = 0; round < 6; round++) {
      const i = round % 3;
      const loader = loaders[i];
      if (!loader) throw new Error('fixture');
      const m = await idx.matrix(['A', 'B', 'C'][i] ?? 'A', loader);
      buffers.add(m.matrix.buffer);
      expect(m.chunkIds.every((id) => id.startsWith(['a', 'b', 'c'][i] ?? 'a'))).toBe(true);
    }
    expect(buffers.size).toBeLessThanOrEqual(2);
    expect(idx.size).toBe(1);
  });

  it('never recycles a buffer that a search still holds', async () => {
    const perWs = 300 * DIMS * 4;
    const idx = newIndex(Math.floor(perWs * 1.2));
    const la = fakeLoader(makeDocs(60, 5, 41, 'a'), { generation: 1, requested: [] });
    const lb = fakeLoader(makeDocs(60, 5, 42, 'b'), { generation: 1, requested: [] });
    const ma = await idx.matrix('A', la);
    idx.pin(ma);
    const mb = await idx.matrix('B', lb); // evicts A while it is pinned
    expect(mb.matrix.buffer).not.toBe(ma.matrix.buffer);
    expect(ma.chunkIds[0]?.startsWith('a')).toBe(true);
    idx.unpin(ma);
  });

  it('sizes a 20 000-chunk workspace matrix within the ADR-0011 budget (deterministic)', async () => {
    // Timing and process memory are measured by `npm run perf:kb` (evals/perf), not here.
    const idx = newIndex();
    const m = await idx.matrix(
      'big',
      fakeLoader(makeDocs(1_000, 20, 42), { generation: 1, requested: [] }),
    );
    expect(m.count).toBe(20_000);
    expect(m.matrix.byteLength).toBe(20_000 * DIMS * 4); // 30.72 MB of vectors
    expect(idx.bytes).toBeLessThan(34 * 1024 * 1024);
  });
});

describe('fusion', () => {
  it('reciprocal rank fusion rewards agreement and weights the text list', () => {
    const v = [
      { chunkId: 'a', documentId: 'A', score: 0.9 },
      { chunkId: 'b', documentId: 'B', score: 0.8 },
    ];
    const agree = fuse(v, [{ chunkId: 'b', documentId: 'B', score: 5 }], { textWeight: 1 });
    expect(agree.map((c) => c.chunkId)).toEqual(['b', 'a']);
    expect(agree[0]).toMatchObject({ vectorRank: 2, textRank: 1, similarity: 0.8, textScore: 5 });
    // A text-only hit: plain RRF ranks it above the second vector hit, weighted RRF below.
    const textOnly = [{ chunkId: 'c', documentId: 'C', score: 4 }];
    expect(fuse(v, textOnly, { textWeight: 1 }).map((c) => c.chunkId)).toEqual(['a', 'c', 'b']);
    expect(fuse(v, textOnly, { textWeight: 0.3 }).map((c) => c.chunkId)).toEqual(['a', 'b', 'c']);
  });

  it('snippets are plain text cut at a word boundary', () => {
    expect(snippet('## Title\n\n**Bold** and [link](https://x.y) `code`')).toBe(
      'Title Bold and link code',
    );
    // ">" is markdown only at the start of a line (a block quote); inside a line it is text.
    expect(snippet('Go to Settings > Billing > Cancel plan, then confirm.')).toBe(
      'Go to Settings > Billing > Cancel plan, then confirm.',
    );
    expect(snippet('> Quoted note: open Billing > Invoices\n>> nested\n\n- 5 > 3 and a -> b')).toBe(
      'Quoted note: open Billing > Invoices nested 5 > 3 and a -> b',
    );
    expect(snippet('\\> a line that starts with a literal sign')).toBe(
      '> a line that starts with a literal sign',
    );
    const long = snippet('word '.repeat(100), 50);
    expect(long.length).toBeLessThanOrEqual(51);
    expect(long.endsWith('…')).toBe(true);
  });
});
