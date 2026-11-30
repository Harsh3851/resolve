/**
 * Vector index benchmark at the ADR-0011 budget (20 000 chunks x 384 dims), kept out of the
 * unit suite because timing and process memory depend on the machine. Run with
 * `npm run perf:kb -w @resolve/api`; it prints the numbers and exits non-zero when a threshold
 * is missed:
 * - the worker-thread search adds little over a same-thread scan (p95 < 2 x scan p95 + 10 ms:
 *   the shared matrix is never copied);
 * - search p95 < 50 ms whenever the machine itself is not saturated (same-thread scan p95 < 25 ms);
 * - the cached matrix stays under 34 MiB accounted.
 * Phase 9 re-measures on the Render instance.
 */
import { performance } from 'node:perf_hooks';
import type { IndexedDocMeta } from '../../src/modules/kb/repository.js';
import {
  BruteForceVectorIndex,
  rowsLoader,
  type VectorLoader,
} from '../../src/modules/kb/retrieval/vector-index.js';

const DIMS = 384;
const ROWS = 20_000;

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

const mib = (n: number) => Math.round((n / 1048576) * 10) / 10;
const pct = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.ceil((p / 100) * xs.length) - 1] ?? 0;

async function main(): Promise<void> {
  const r = rng(42);
  const docs: IndexedDocMeta[] = Array.from({ length: 1_000 }, (_, i) => ({
    id: `d${String(i)}`,
    indexedVersion: 1,
    indexSeq: 1,
    embeddingModel: 'm',
    title: `Doc ${String(i)}`,
    status: 'published',
    visibility: 'internal',
    collectionId: null,
    sourceType: 'markdown',
  }));
  const loader: VectorLoader = {
    model: 'm',
    generation: () => Promise.resolve(1),
    documents: () => Promise.resolve(docs),
    ...rowsLoader(() =>
      Promise.resolve(
        Array.from({ length: ROWS }, (_, i) => ({
          id: `c${String(i)}`,
          documentId: `d${String(i % 1_000)}`,
          embedding: new Uint8Array(unit(r).buffer),
        })),
      ),
    ),
  };
  const idx = new BruteForceVectorIndex({ maxBytes: 64 * 1024 * 1024, dims: DIMS });
  const before = process.memoryUsage();
  const t0 = performance.now();
  const m = await idx.matrix('bench', loader);
  const buildMs = performance.now() - t0;
  const after = process.memoryUsage();

  const scan = (q: Float32Array) => {
    let best = -1;
    for (let row = 0; row < m.count; row++) {
      let s = 0;
      const off = row * DIMS;
      for (let d = 0; d < DIMS; d++) s += (m.matrix[off + d] ?? 0) * (q[d] ?? 0);
      if (s > best) best = s;
    }
    return best;
  };
  const raw: number[] = [];
  for (let i = 0; i < 20; i++) {
    const q = unit(r);
    const s = performance.now();
    scan(q);
    raw.push(performance.now() - s);
  }
  await idx.search(m, unit(r), 8); // warm the worker
  const lat: number[] = [];
  for (let i = 0; i < 100; i++) {
    const q = unit(r);
    const s = performance.now();
    await idx.search(m, q, 50);
    lat.push(performance.now() - s);
  }
  const accounted = idx.bytes;
  await idx.close();

  const report = {
    rows: m.count,
    matrixMiB: mib(m.matrix.byteLength),
    accountedMiB: mib(accounted),
    arrayBuffersDeltaMiB: mib(after.arrayBuffers - before.arrayBuffers),
    rssDeltaMiB: mib(after.rss - before.rss),
    buildMs: Math.round(buildMs),
    searchMs: { p50: Math.round(pct(lat, 50) * 10) / 10, p95: Math.round(pct(lat, 95) * 10) / 10 },
    sameThreadScanP95Ms: Math.round(pct(raw, 95) * 10) / 10,
  };
  const failures: string[] = [];
  if (m.count !== ROWS) failures.push(`expected ${String(ROWS)} rows`);
  if (report.accountedMiB >= 34) failures.push('accounted matrix >= 34 MiB');
  if (report.searchMs.p95 >= report.sameThreadScanP95Ms * 2 + 10) {
    failures.push('worker search p95 is not within 2x the same-thread scan + 10 ms');
  }
  if (report.sameThreadScanP95Ms < 25 && report.searchMs.p95 >= 50) {
    failures.push('search p95 >= 50 ms on an unsaturated machine');
  }
  process.stdout.write(`${JSON.stringify({ vectorIndex: report, failures }, null, 2)}\n`);
  if (failures.length > 0) process.exit(1);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
