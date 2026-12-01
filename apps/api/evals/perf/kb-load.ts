/**
 * KB load and memory measurement (PLAN Phase 4 acceptance): indexes a 1 000-document fixture
 * (20 chunks each = the 20 000-chunk workspace budget) through the real ingestion pipeline,
 * then runs concurrent hybrid searches and reports latency and process memory.
 *
 *   npm run perf:kb -w @resolve/api
 *
 * Embeddings come from a deterministic in-process stand-in with the production shape (384-dim
 * vectors, no model loaded), because production calls Workers AI over HTTP and holds no model
 * in memory: the numbers are the API's own footprint for the 512 MB Render budget.
 */
import { performance } from 'node:perf_hooks';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createMongo } from '../../src/infra/mongo/connection.js';
import type { JobContext } from '../../src/infra/jobs/runner.js';
import {
  runInTenant,
  setSystemScopeAuditor,
  toWorkspaceId,
} from '../../src/infra/tenancy/context.js';
import { createLogger } from '../../src/observability/logger.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  guardVectors,
  type EmbeddingProvider,
} from '../../src/modules/kb/embeddings/provider.js';
import { createIngestHandler } from '../../src/modules/kb/ingest/pipeline.js';
import { KbRepository } from '../../src/modules/kb/repository.js';
import { KbSearchService } from '../../src/modules/kb/retrieval/search.js';
import { BruteForceVectorIndex } from '../../src/modules/kb/retrieval/vector-index.js';
import { contentHash } from '../../src/modules/kb/service.js';

const WS = toWorkspaceId('01JEVA0000000000000000PERF');
const DOCS = Number(process.env['KB_PERF_DOCS'] ?? 1_000);
const SECTIONS = 20;
const logger = createLogger('silent');
setSystemScopeAuditor(() => undefined);
process.env['MONGOMS_VERSION'] ??= '7.0.24';

/** Hashed bag-of-words vectors: production-shaped output without an in-process model. */
const standIn: EmbeddingProvider = {
  name: 'stand-in',
  model: EMBEDDING_MODEL,
  dimensions: EMBEDDING_DIMENSIONS,
  embed: (texts) =>
    Promise.resolve(
      guardVectors(
        texts.map((t) => {
          const v = new Float32Array(EMBEDDING_DIMENSIONS);
          for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
            let h = 2166136261;
            for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
            const idx = (h >>> 0) % EMBEDDING_DIMENSIONS;
            v[idx] = (v[idx] ?? 0) + 1;
          }
          v[0] = (v[0] ?? 0) + 0.01;
          return v;
        }),
        texts.length,
        EMBEDDING_DIMENSIONS,
      ),
    ),
  circuitState: () => 'closed',
  close: () => Promise.resolve(),
};

// A realistic vocabulary: 4 000 pseudo-words drawn with a Zipf-like skew, so a query term
// matches a few percent of the chunks (a 30-word vocabulary would make every chunk match).
const SYLLABLES = [
  'ka',
  'lo',
  'mi',
  'ten',
  'ra',
  'vo',
  'sul',
  'pe',
  'dar',
  'ni',
  'qua',
  'zen',
  'tri',
  'mo',
  'bel',
  'cu',
];
const WORDS = Array.from({ length: 4_000 }, (_, i) => {
  let w = '';
  let n = i + 17;
  do {
    w += SYLLABLES[n % SYLLABLES.length] ?? '';
    n = Math.floor(n / SYLLABLES.length);
  } while (n > 0);
  return w;
});
let seed = 12345;
const rand = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const zipfWord = () => WORDS[Math.floor(WORDS.length * rand() ** 2.5)] ?? 'ka';

function documentBody(i: number): string {
  const sections: string[] = [];
  for (let s = 0; s < SECTIONS; s++) {
    const words = Array.from({ length: 60 }, zipfWord);
    sections.push(`## Topic ${String(i)}-${String(s)}\n\n${words.join(' ')}.`);
  }
  return `# Document ${String(i)}\n\n${sections.join('\n\n')}`;
}

const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;
const percentile = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.ceil((p / 100) * xs.length) - 1] ?? 0;

async function main(): Promise<void> {
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const mongo = createMongo({ uri: replSet.getUri('resolve_perf'), autoIndex: true, logger });
  await mongo.connect();
  const repo = new KbRepository(mongo.connection);
  await repo.ensureIndexes();
  const ingest = createIngestHandler({
    connection: mongo.connection,
    repo,
    embeddings: standIn,
    events: { publish: () => Promise.resolve() },
    logger,
    maxChunksPerWorkspace: 20_000,
  });
  const memStart = process.memoryUsage();
  let peakRss = memStart.rss;
  const sample = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 50);

  try {
    const t0 = performance.now();
    await runInTenant({ workspaceId: WS }, async () => {
      for (let i = 0; i < DOCS; i++) {
        const body = documentBody(i);
        const now = new Date();
        const doc = await repo.transaction((session) =>
          repo.insertDocument(
            {
              workspaceId: WS,
              kind: 'article',
              title: `Document ${String(i)}`,
              body,
              bodyHtml: '',
              sourceType: 'markdown',
              status: 'published',
              visibility: 'internal',
              collectionId: null,
              tags: [],
              version: 1,
              contentHash: contentHash(body),
              authorId: null,
              updatedBy: null,
              file: null,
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
              publishedAt: now,
              createdAt: now,
              updatedAt: now,
            },
            session,
          ),
        );
        const job: JobContext = {
          id: `perf-${String(i)}`,
          type: 'kb.ingest',
          workspaceId: WS,
          payload: { documentId: String(doc._id), version: 1 },
          attempt: 1,
          maxAttempts: 1,
          finalAttempt: true,
          signal: new AbortController().signal,
          assertLease: () => Promise.resolve(),
        };
        await ingest(job);
      }
    });
    const ingestMs = performance.now() - t0;
    const chunks = await runInTenant({ workspaceId: WS }, () => repo.countChunks(WS));
    const afterIngest = process.memoryUsage();

    const index = new BruteForceVectorIndex({
      maxBytes: 64 * 1024 * 1024,
      dims: EMBEDDING_DIMENSIONS,
    });
    const search = new KbSearchService(repo, standIn, index);
    const t1 = performance.now();
    const m = await runInTenant({ workspaceId: WS }, () => search.matrix(WS));
    const coldLoadMs = performance.now() - t1;
    const afterLoad = process.memoryUsage();

    const latencies: number[] = [];
    const parts = { vectorMs: [] as number[], textMs: [] as number[] };
    const runQuery = async (i: number) => {
      const q = `${zipfWord()} ${zipfWord()} ${WORDS[(i * 37) % WORDS.length] ?? ''}`;
      const s = performance.now();
      const out = await runInTenant({ workspaceId: WS }, () =>
        search.run(WS, { query: q, k: 8, mode: 'hybrid', filters: { includeDrafts: false } }),
      );
      return { ms: performance.now() - s, out };
    };
    // Latency: one query at a time (the retrieval budget).
    for (let i = 0; i < 200; i++) {
      const { ms, out } = await runQuery(i);
      latencies.push(ms);
      parts.vectorMs.push(out.timings.vectorMs);
      parts.textMs.push(out.timings.textMs);
    }
    // Throughput: 8 concurrent clients.
    const queries = 400;
    const concurrency = 8;
    const concurrent: number[] = [];
    let next = 0;
    const t2 = performance.now();
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < queries) {
          concurrent.push((await runQuery(next++)).ms);
        }
      }),
    );
    const searchWall = performance.now() - t2;
    global.gc?.();
    const afterSearch = process.memoryUsage();

    // Churn (review M4): three full-size workspaces behind a cache that holds only one, so
    // every search alternates cold loads. Vectors are inserted directly (random unit vectors).
    const churnIds = ['01JEVA00000000000000CHRN1A', '01JEVA00000000000000CHRN2B'].map((w) =>
      toWorkspaceId(w),
    );
    for (const cws of churnIds) {
      await runInTenant({ workspaceId: cws }, async () => {
        const now = new Date();
        for (let d = 0; d < DOCS; d++) {
          const doc = await repo.transaction((session) =>
            repo.insertDocument(
              {
                workspaceId: cws,
                kind: 'article',
                title: `C${String(d)}`,
                body: 'churn',
                bodyHtml: '',
                sourceType: 'markdown',
                status: 'published',
                visibility: 'internal',
                collectionId: null,
                tags: [],
                version: 1,
                contentHash: `${cws}-${String(d)}`,
                authorId: null,
                updatedBy: null,
                file: null,
                index: {
                  state: 'ready',
                  indexedVersion: 1,
                  chunkCount: SECTIONS,
                  embeddingModel: EMBEDDING_MODEL,
                  error: null,
                  attempts: 1,
                  progress: null,
                  requestSeq: 0,
                  indexSeq: 1,
                  updatedAt: now,
                },
                publishedAt: now,
                createdAt: now,
                updatedAt: now,
              },
              session,
            ),
          );
          await repo.replaceVersionChunks(
            cws,
            String(doc._id),
            1,
            Array.from({ length: SECTIONS }, (_, ord) => {
              const v = new Float32Array(EMBEDDING_DIMENSIONS).map(() => rand() - 0.5);
              return {
                ord,
                headingPath: [],
                anchor: null,
                context: 'c',
                text: `${zipfWord()} churn`,
                tokenCount: 3,
                hash: `${String(d)}-${String(ord)}`,
                embedding: Buffer.from(v.buffer),
                embeddingModel: EMBEDDING_MODEL,
                dims: EMBEDDING_DIMENSIONS,
                createdAt: now,
              };
            }),
          );
        }
        await repo.bumpGeneration(cws);
      });
    }
    global.gc?.();
    const churnStartRss = process.memoryUsage().rss;
    const peakBeforeChurn = peakRss;
    peakRss = churnStartRss;
    const churnIndex = new BruteForceVectorIndex({
      maxBytes: 40 * 1024 * 1024,
      dims: EMBEDDING_DIMENSIONS,
    });
    const churnSearch = new KbSearchService(repo, standIn, churnIndex);
    const all = [WS, ...churnIds];
    const churnLat: number[] = [];
    for (let i = 0; i < 12; i++) {
      const w = all[i % all.length] ?? WS;
      const s = performance.now();
      await runInTenant({ workspaceId: w }, () =>
        churnSearch.run(w, {
          query: zipfWord(),
          k: 8,
          mode: 'vector',
          filters: { includeDrafts: false },
        }),
      );
      churnLat.push(performance.now() - s);
    }
    await churnIndex.close();
    global.gc?.();
    const afterChurn = process.memoryUsage();
    clearInterval(sample);

    const report = {
      documents: DOCS,
      chunks,
      ingest: {
        totalMs: Math.round(ingestMs),
        perDocumentMs: Math.round((ingestMs / DOCS) * 10) / 10,
      },
      vectorCache: {
        rows: m.count,
        matrixMiB: mb(m.matrix.byteLength),
        accountedMiB: mb(m.bytes),
        coldLoadMs: Math.round(coldLoadMs),
      },
      search: {
        sequential: {
          queries: latencies.length,
          p50Ms: Math.round(percentile(latencies, 50) * 10) / 10,
          p95Ms: Math.round(percentile(latencies, 95) * 10) / 10,
          p95VectorMs: Math.round(percentile(parts.vectorMs, 95) * 10) / 10,
          p95TextMs: Math.round(percentile(parts.textMs, 95) * 10) / 10,
        },
        concurrent: {
          queries,
          concurrency,
          throughputPerSec: Math.round((queries / searchWall) * 1000),
          p95Ms: Math.round(percentile(concurrent, 95) * 10) / 10,
        },
      },
      memoryMiB: {
        start: { rss: mb(memStart.rss), heapUsed: mb(memStart.heapUsed) },
        afterIngest: { rss: mb(afterIngest.rss), heapUsed: mb(afterIngest.heapUsed) },
        afterCacheLoad: {
          rss: mb(afterLoad.rss),
          heapUsed: mb(afterLoad.heapUsed),
          arrayBuffers: mb(afterLoad.arrayBuffers),
        },
        afterSearchLoad: {
          rss: mb(afterSearch.rss),
          heapUsed: mb(afterSearch.heapUsed),
          arrayBuffers: mb(afterSearch.arrayBuffers),
        },
        afterChurn: { rss: mb(afterChurn.rss), arrayBuffers: mb(afterChurn.arrayBuffers) },
        peakRssBeforeChurn: mb(peakBeforeChurn),
        churnStartRss: mb(churnStartRss),
        peakRssDuringChurnSearches: mb(peakRss),
      },
      churn: {
        workspaces: all.length,
        chunksEach: chunks,
        cacheCapMiB: 40,
        searches: churnLat.length,
        p50Ms: Math.round(percentile(churnLat, 50)),
        p95Ms: Math.round(percentile(churnLat, 95)),
      },
      bottleneck:
        percentile(parts.textMs, 95) > percentile(parts.vectorMs, 95)
          ? 'mongo $text'
          : 'vector scan',
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    await index.close();
    // The 512 MB Render budget: RSS must stay under 480 MiB through load and churn.
    const worst = Math.max(peakRss, peakBeforeChurn);
    if (worst > 480 * 1024 * 1024) {
      process.stderr.write(`peak RSS ${String(mb(worst))} MiB exceeds the 480 MiB budget\n`);
      process.exitCode = 1;
    }
  } finally {
    clearInterval(sample);
    await mongo.close();
    await replSet.stop();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
