/**
 * Retrieval eval (Phase 4; Phase 8 runs it in CI): indexes the labelled support KB in
 * `kb/*.md` through the real ingestion pipeline (chunking + local bge-small embeddings) into an
 * in-memory Mongo replica set, runs every query of `queries.jsonl` through the real hybrid
 * search and reports recall@k and MRR per mode, the effect of the bge query instruction, a
 * similarity-floor sweep (answerable recall vs unanswerable rejection) and search latency.
 *
 *   npm run eval:retrieval -w @resolve/api                     # print the report
 *   npm run eval:retrieval -w @resolve/api -- --write-baseline # also update baseline.json
 *
 * Deterministic: local model, pinned revision, no network after the first model download.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { KbSearchMode } from '@resolve/shared';
import { createMongo } from '../../src/infra/mongo/connection.js';
import type { JobContext } from '../../src/infra/jobs/runner.js';
import {
  runInTenant,
  setSystemScopeAuditor,
  toWorkspaceId,
} from '../../src/infra/tenancy/context.js';
import { createLogger } from '../../src/observability/logger.js';
import { LocalEmbeddings } from '../../src/modules/kb/embeddings/local.js';
import { defaultModelCacheDir } from '../../src/modules/kb/embeddings/model-files.js';
import type { EmbeddingProvider } from '../../src/modules/kb/embeddings/provider.js';
import { createIngestHandler } from '../../src/modules/kb/ingest/pipeline.js';
import { sanitiseMarkdown } from '../../src/modules/kb/ingest/normalise.js';
import { KbRepository } from '../../src/modules/kb/repository.js';
import { TEXT_WEIGHT } from '../../src/modules/kb/retrieval/fusion.js';
import { DEFAULT_MIN_SCORE, KbSearchService } from '../../src/modules/kb/retrieval/search.js';
import { BruteForceVectorIndex } from '../../src/modules/kb/retrieval/vector-index.js';
import { contentHash } from '../../src/modules/kb/service.js';

interface Query {
  id: string;
  query: string;
  expected: string[];
}

const DIR = import.meta.dirname;
const KS = [1, 3, 5, 8] as const;
const WS = toWorkspaceId('01JEVA0000000000000000RAGX');
const logger = createLogger('silent');
setSystemScopeAuditor(() => undefined);
process.env['MONGOMS_VERSION'] ??= '7.0.24';

/** Same model, but queries are embedded WITH the bge retrieval instruction (ablation). */
class WithInstruction implements EmbeddingProvider {
  readonly name = 'local-with-instruction';
  constructor(private readonly inner: EmbeddingProvider) {}
  get model() {
    return this.inner.model;
  }
  get dimensions() {
    return this.inner.dimensions;
  }
  embed(texts: readonly string[], opts: Parameters<EmbeddingProvider['embed']>[1]) {
    return this.inner.embed(texts, { ...opts, instructed: true });
  }
  circuitState() {
    return this.inner.circuitState();
  }
  close() {
    return Promise.resolve();
  }
}

function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

async function main(): Promise<void> {
  const writeBaseline = process.argv.includes('--write-baseline');
  const queries = readFileSync(join(DIR, 'queries.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Query);
  const files = readdirSync(join(DIR, 'kb'))
    .filter((f) => f.endsWith('.md'))
    .sort();

  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const mongo = createMongo({ uri: replSet.getUri('resolve_eval'), autoIndex: true, logger });
  await mongo.connect();
  const model = new LocalEmbeddings({
    cacheDir: process.env['EMBEDDINGS_MODEL_CACHE'] ?? defaultModelCacheDir(),
  });
  const repo = new KbRepository(mongo.connection);
  await repo.ensureIndexes();

  try {
    // ---------------------------------------------------------------- ingest
    const slugOf = new Map<string, string>();
    const ingest = createIngestHandler({
      repo,
      embeddings: model,
      events: { publish: () => Promise.resolve() },
      logger,
      maxChunksPerWorkspace: 20_000,
    });
    const t0 = performance.now();
    let chunkTotal = 0;
    await runInTenant({ workspaceId: WS }, async () => {
      for (const file of files) {
        const raw = readFileSync(join(DIR, 'kb', file), 'utf8');
        const body = sanitiseMarkdown(raw);
        const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? file;
        const now = new Date();
        const doc = await repo.transaction((session) =>
          repo.insertDocument(
            {
              workspaceId: WS,
              kind: 'file',
              title,
              body,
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
                updatedAt: now,
              },
              publishedAt: now,
              createdAt: now,
              updatedAt: now,
            },
            session,
          ),
        );
        const id = String(doc._id);
        slugOf.set(id, file.replace(/\.md$/, ''));
        const job: JobContext = {
          id: `eval-${id}`,
          type: 'kb.ingest',
          workspaceId: WS,
          payload: { documentId: id, version: 1 },
          attempt: 1,
          maxAttempts: 1,
          finalAttempt: true,
          signal: new AbortController().signal,
          assertLease: () => Promise.resolve(),
        };
        await ingest(job);
        const indexed = await repo.findDocument(WS, id);
        if (indexed?.index.state !== 'ready')
          throw new Error(`${file} did not index: ${indexed?.index.error ?? ''}`);
        chunkTotal += indexed.index.chunkCount;
      }
    });
    const ingestMs = performance.now() - t0;

    // ---------------------------------------------------------------- search
    const index = new BruteForceVectorIndex({ maxBytes: 64 * 1024 * 1024, dims: model.dimensions });
    const answerable = queries.filter((q) => q.expected.length > 0);
    const unanswerable = queries.filter((q) => q.expected.length === 0);

    const evaluate = async (
      provider: EmbeddingProvider,
      mode: KbSearchMode,
      textWeight?: number,
    ) => {
      const search = new KbSearchService(repo, provider, index, DEFAULT_MIN_SCORE, textWeight);
      const recall: Record<number, number[]> = { 1: [], 3: [], 5: [], 8: [] };
      const rr: number[] = [];
      const latency: number[] = [];
      const misses: string[] = [];
      const topSim = new Map<string, number[]>(); // per query: similarity of each ranked doc
      const ranked = new Map<string, string[]>();
      for (const q of queries) {
        const out = await runInTenant({ workspaceId: WS }, () =>
          search.run(WS, {
            query: q.query,
            k: 8,
            mode,
            minScore: 0,
            filters: { includeDrafts: false },
          }),
        );
        latency.push(out.timings.totalMs);
        const docs = out.results.map((r) => slugOf.get(r.documentId) ?? '');
        ranked.set(q.id, docs);
        topSim.set(
          q.id,
          out.results.map((r) => r.similarity ?? 0),
        );
        if (q.expected.length === 0) continue;
        for (const k of KS) {
          const hit = q.expected.filter((e) => docs.slice(0, k).includes(e)).length;
          recall[k]?.push(hit / q.expected.length);
        }
        const first = docs.findIndex((d) => q.expected.includes(d));
        rr.push(first < 0 ? 0 : 1 / (first + 1));
        if (!docs.slice(0, 8).some((d) => q.expected.includes(d))) misses.push(q.id);
      }
      const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
      return {
        recall: Object.fromEntries(KS.map((k) => [`@${String(k)}`, round(mean(recall[k] ?? []))])),
        mrr: round(mean(rr)),
        latencyMs: { p50: round(percentile(latency, 50)), p95: round(percentile(latency, 95)) },
        misses,
        topSim,
        ranked,
      };
    };

    const hybrid = await evaluate(model, 'hybrid');
    const vector = await evaluate(model, 'vector');
    const text = await evaluate(model, 'text');
    const hybridInstr = await evaluate(new WithInstruction(model), 'hybrid');
    const vectorInstr = await evaluate(new WithInstruction(model), 'vector');
    const equalWeights = await evaluate(model, 'hybrid', 1);
    const midText = await evaluate(model, 'hybrid', 0.5);

    // Floor sweep on hybrid results: keep a ranked doc only when its similarity >= floor.
    const sweep = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75].map((floor) => {
      let kept = 0;
      for (const q of answerable) {
        const docs = hybrid.ranked.get(q.id) ?? [];
        const sims = hybrid.topSim.get(q.id) ?? [];
        const found = q.expected.filter((e) => {
          const i = docs.indexOf(e);
          return i >= 0 && (sims[i] ?? 0) >= floor;
        }).length;
        kept += found / q.expected.length;
      }
      const rejected = unanswerable.filter((q) =>
        (hybrid.topSim.get(q.id) ?? []).every((s) => s < floor),
      ).length;
      return {
        floor,
        answerableRecallAt8: round(kept / answerable.length),
        unanswerableRejected: `${String(rejected)}/${String(unanswerable.length)}`,
      };
    });

    const report = {
      generatedAt: new Date().toISOString(),
      model: model.model,
      documents: files.length,
      chunks: chunkTotal,
      queries: { answerable: answerable.length, unanswerable: unanswerable.length },
      chunking: { targetTokens: 350, overlap: 0.15 },
      ingestMs: Math.round(ingestMs),
      defaultMinScore: DEFAULT_MIN_SCORE,
      textWeight: TEXT_WEIGHT,
      modes: {
        hybrid: {
          recall: hybrid.recall,
          mrr: hybrid.mrr,
          latencyMs: hybrid.latencyMs,
          misses: hybrid.misses,
        },
        vector: {
          recall: vector.recall,
          mrr: vector.mrr,
          latencyMs: vector.latencyMs,
          misses: vector.misses,
        },
        text: {
          recall: text.recall,
          mrr: text.mrr,
          latencyMs: text.latencyMs,
          misses: text.misses,
        },
        hybridWithQueryInstruction: { recall: hybridInstr.recall, mrr: hybridInstr.mrr },
        vectorWithQueryInstruction: { recall: vectorInstr.recall, mrr: vectorInstr.mrr },
        hybridEqualWeights: { recall: equalWeights.recall, mrr: equalWeights.mrr },
        hybridTextWeight05: { recall: midText.recall, mrr: midText.mrr },
      },
      floorSweep: sweep,
    };

    const line = (name: string, r: { recall: Record<string, number>; mrr: number }) =>
      `${name.padEnd(38)} ${KS.map((k) => String(r.recall[`@${String(k)}`]).padEnd(7)).join('')}${String(r.mrr)}`;
    const out = [
      `Retrieval eval: ${String(files.length)} documents, ${String(chunkTotal)} chunks, ${String(answerable.length)} answerable + ${String(unanswerable.length)} unanswerable queries (ingest ${String(report.ingestMs)} ms)`,
      `${'mode'.padEnd(38)} R@1    R@3    R@5    R@8    MRR`,
      line(`hybrid (weighted RRF, text ${String(TEXT_WEIGHT)})`, hybrid),
      line('vector only', vector),
      line('text only ($text)', text),
      line('hybrid, with query instruction', hybridInstr),
      line('vector, with query instruction', vectorInstr),
      line('hybrid, text weight 1.0 (plain RRF)', equalWeights),
      line('hybrid, text weight 0.5', midText),
      `hybrid misses @8: ${hybrid.misses.join(', ') || 'none'}`,
      `search latency (hybrid, incl. query embedding): p50 ${String(hybrid.latencyMs.p50)} ms, p95 ${String(hybrid.latencyMs.p95)} ms`,
      'similarity floor sweep (hybrid):',
      ...sweep.map(
        (s) =>
          `  floor ${s.floor.toFixed(2)}: answerable recall@8 ${String(s.answerableRecallAt8)}, unanswerable rejected ${s.unanswerableRejected}`,
      ),
    ];
    process.stdout.write(`${out.join('\n')}\n`);
    if (writeBaseline) {
      writeFileSync(join(DIR, 'baseline.json'), `${JSON.stringify(report, null, 2)}\n`);
      process.stdout.write('baseline.json updated\n');
    }
    await index.close();
  } finally {
    await model.close();
    await mongo.close();
    await replSet.stop();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
