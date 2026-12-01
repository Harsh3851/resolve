/**
 * Retrieval eval (Phase 4; Phase 8 runs it in CI).
 *
 * Indexes the labelled support KB in `kb/*.md` (36 articles, several deliberately confusable)
 * through the real ingestion pipeline (CommonMark sanitiser, chunker, local bge-small
 * embeddings) into an in-memory Mongo replica set, then runs `queries.jsonl` through the real
 * hybrid search.
 *
 * Honesty rules (review M5):
 * - Queries carry chunk-level labels (document + heading anchor of the answering section).
 * - Queries are split into `tune` and `test` halves. The fusion weight, the query instruction
 *   and the similarity floor are chosen on `tune` ONLY; the headline numbers are `test`, with
 *   bootstrap 95 % confidence intervals.
 * - Unanswerable queries include hard negatives (on-topic questions the KB does not answer).
 *
 *   npm run eval:retrieval -w @resolve/api                     # print the report
 *   npm run eval:retrieval -w @resolve/api -- --write-baseline # also update baseline.json
 *   npm run eval:retrieval -w @resolve/api -- --json out.json  # also write the report (CI gate)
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
import { markdownSanitiser } from '../../src/modules/kb/ingest/safe-markdown.js';
import { KbRepository } from '../../src/modules/kb/repository.js';
import { TEXT_WEIGHT } from '../../src/modules/kb/retrieval/fusion.js';
import { DEFAULT_MIN_SCORE, KbSearchService } from '../../src/modules/kb/retrieval/search.js';
import { BruteForceVectorIndex } from '../../src/modules/kb/retrieval/vector-index.js';
import { contentHash } from '../../src/modules/kb/service.js';

interface Label {
  doc: string;
  anchor: string;
}
interface Query {
  id: string;
  query: string;
  expected: Label[];
  split: 'tune' | 'test';
  lexical?: boolean;
  hard?: boolean;
}
interface Ranked {
  doc: string;
  anchor: string | null;
  similarity: number;
}

const DIR = import.meta.dirname;
const KS = [1, 3, 5, 8] as const;
const WS = toWorkspaceId('01JEVA0000000000000000RAGX');
const logger = createLogger('silent');
setSystemScopeAuditor(() => undefined);
process.env['MONGOMS_VERSION'] ??= '7.0.24';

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

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Deterministic bootstrap 95 % interval of the mean. */
function ci(xs: number[], iterations = 2_000): [number, number] {
  if (xs.length === 0) return [0, 0];
  let seed = 7;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let s = 0;
    for (const _ of xs) s += xs[Math.floor(rand() * xs.length)] ?? 0;
    means.push(s / xs.length);
  }
  means.sort((a, b) => a - b);
  return [
    round(means[Math.floor(iterations * 0.025)] ?? 0),
    round(means[Math.floor(iterations * 0.975)] ?? 0),
  ];
}

function scores(qs: Query[], ranked: Map<string, Ranked[]>) {
  const recall: Record<number, number[]> = { 1: [], 3: [], 5: [], 8: [] };
  const chunkHit: Record<number, number[]> = { 1: [], 3: [], 5: [], 8: [] };
  const rr: number[] = [];
  const misses: string[] = [];
  for (const q of qs) {
    const r = ranked.get(q.id) ?? [];
    const docs = r.map((x) => x.doc);
    const wantDocs = [...new Set(q.expected.map((e) => e.doc))];
    for (const k of KS) {
      const top = r.slice(0, k);
      recall[k]?.push(
        wantDocs.filter((d) => docs.slice(0, k).includes(d)).length / wantDocs.length,
      );
      chunkHit[k]?.push(
        top.some((x) => q.expected.some((e) => e.doc === x.doc && e.anchor === x.anchor)) ? 1 : 0,
      );
    }
    const first = docs.findIndex((d) => wantDocs.includes(d));
    rr.push(first < 0 ? 0 : 1 / (first + 1));
    if (first < 0 || first >= 8) misses.push(q.id);
  }
  return {
    n: qs.length,
    recall: Object.fromEntries(KS.map((k) => [`@${String(k)}`, round(mean(recall[k] ?? []))])),
    chunkHit: Object.fromEntries(KS.map((k) => [`@${String(k)}`, round(mean(chunkHit[k] ?? []))])),
    mrr: round(mean(rr)),
    mrrCi95: ci(rr),
    recallAt3Ci95: ci(recall[3] ?? []),
    misses,
  };
}

/** Floor decision on one split: answerable recall@8 kept, unanswerable fully rejected. */
function floorAt(floor: number, ans: Query[], unans: Query[], ranked: Map<string, Ranked[]>) {
  let kept = 0;
  for (const q of ans) {
    const r = ranked.get(q.id) ?? [];
    const wantDocs = [...new Set(q.expected.map((e) => e.doc))];
    kept +=
      wantDocs.filter((d) => r.slice(0, 8).some((x) => x.doc === d && x.similarity >= floor))
        .length / wantDocs.length;
  }
  const rejected = unans.filter((q) => (ranked.get(q.id) ?? []).every((x) => x.similarity < floor));
  const recall = kept / Math.max(1, ans.length);
  const rejection = rejected.length / Math.max(1, unans.length);
  const hard = unans.filter((q) => q.hard);
  return {
    floor,
    answerableRecallAt8: round(recall),
    unanswerableRejected: `${String(rejected.length)}/${String(unans.length)}`,
    hardNegativesRejected: `${String(rejected.filter((q) => q.hard).length)}/${String(hard.length)}`,
    balanced: round((recall + rejection) / 2),
  };
}

async function main(): Promise<void> {
  const writeBaseline = process.argv.includes('--write-baseline');
  const jsonAt = process.argv.indexOf('--json');
  const jsonOut = jsonAt >= 0 ? process.argv[jsonAt + 1] : undefined;
  if (jsonAt >= 0 && !jsonOut) throw new Error('--json needs an output path');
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
    // ------------------------------------------------------------------- ingest
    const slugOf = new Map<string, string>();
    const anchorsOf = new Map<string, Set<string>>();
    const ingest = createIngestHandler({
      connection: mongo.connection,
      repo,
      embeddings: model,
      events: { publish: () => Promise.resolve() },
      logger,
      maxChunksPerWorkspace: 20_000,
      dailyEmbeddingQuota: 1_000_000,
    });
    const t0 = performance.now();
    let chunkTotal = 0;
    await runInTenant({ workspaceId: WS }, async () => {
      for (const file of files) {
        const slug = file.replace(/\.md$/, '');
        const safe = await markdownSanitiser.sanitise(readFileSync(join(DIR, 'kb', file), 'utf8'));
        const title = /^#\s+(.+)$/m.exec(safe.markdown)?.[1]?.trim() ?? slug;
        const now = new Date();
        const doc = await repo.transaction((session) =>
          repo.insertDocument(
            {
              workspaceId: WS,
              kind: 'file',
              title,
              body: safe.markdown,
              bodyHtml: safe.html,
              sourceType: 'markdown',
              status: 'published',
              visibility: 'internal',
              collectionId: null,
              tags: [],
              version: 1,
              contentHash: contentHash(safe.markdown),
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
        const id = String(doc._id);
        slugOf.set(id, slug);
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
        anchorsOf.set(slug, new Set((await repo.listChunks(WS, id, 1)).map((c) => c.anchor ?? '')));
      }
    });
    const ingestMs = performance.now() - t0;
    // Every label must point at a real section (a typo would silently lower the scores).
    for (const q of queries) {
      for (const e of q.expected) {
        if (!anchorsOf.get(e.doc)?.has(e.anchor))
          throw new Error(`${q.id}: no section ${e.doc}#${e.anchor}`);
      }
    }

    // ------------------------------------------------------------------- search
    const index = new BruteForceVectorIndex({ maxBytes: 64 * 1024 * 1024, dims: model.dimensions });
    const latency: number[] = [];
    const run = async (provider: EmbeddingProvider, mode: KbSearchMode, textWeight: number) => {
      const search = new KbSearchService(repo, provider, index, DEFAULT_MIN_SCORE, textWeight);
      const ranked = new Map<string, Ranked[]>();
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
        ranked.set(
          q.id,
          out.results.map((r) => ({
            doc: slugOf.get(r.documentId) ?? '',
            anchor: r.anchor,
            similarity: r.similarity ?? 0,
          })),
        );
      }
      return ranked;
    };
    const by = (split: 'tune' | 'test') => ({
      ans: queries.filter((q) => q.split === split && q.expected.length > 0),
      unans: queries.filter((q) => q.split === split && q.expected.length === 0),
    });
    const tune = by('tune');
    const test = by('test');

    // Tuning grid, scored on the tune split only.
    const weights = [0.1, 0.3, 0.5, 1.0];
    const grid: {
      weight: number;
      instructed: boolean;
      tuneMrr: number;
      ranked: Map<string, Ranked[]>;
    }[] = [];
    for (const instructed of [false, true]) {
      const provider = instructed ? new WithInstruction(model) : model;
      for (const weight of weights) {
        const ranked = await run(provider, 'hybrid', weight);
        grid.push({ weight, instructed, tuneMrr: scores(tune.ans, ranked).mrr, ranked });
      }
    }
    grid.sort((a, b) => b.tuneMrr - a.tuneMrr || a.weight - b.weight);
    const chosen = grid[0];
    if (!chosen) throw new Error('empty grid');
    const floors = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75];
    const tuneFloors = floors.map((f) => floorAt(f, tune.ans, tune.unans, chosen.ranked));
    const chosenFloor =
      [...tuneFloors].sort((a, b) => b.balanced - a.balanced || a.floor - b.floor)[0]?.floor ?? 0.6;

    const vectorOnly = await run(model, 'vector', 0);
    const textOnly = await run(model, 'text', 1);
    const lexicalTest = test.ans.filter((q) => q.lexical);
    const report = {
      generatedAt: new Date().toISOString(),
      model: model.model,
      documents: files.length,
      chunks: chunkTotal,
      queries: {
        tune: { answerable: tune.ans.length, unanswerable: tune.unans.length },
        test: { answerable: test.ans.length, unanswerable: test.unans.length },
        hardNegatives: queries.filter((q) => q.hard).length,
      },
      ingestMs: Math.round(ingestMs),
      chosenOnTune: {
        textWeight: chosen.weight,
        queryInstruction: chosen.instructed,
        minScore: chosenFloor,
      },
      codeDefaults: {
        textWeight: TEXT_WEIGHT,
        minScore: DEFAULT_MIN_SCORE,
        queryInstruction: false,
      },
      tuneGrid: grid.map((g) => ({
        weight: g.weight,
        instructed: g.instructed,
        tuneMrr: g.tuneMrr,
      })),
      test: {
        hybrid: scores(test.ans, chosen.ranked),
        vectorOnly: scores(test.ans, vectorOnly),
        textOnly: scores(test.ans, textOnly),
        lexicalSubset: {
          n: lexicalTest.length,
          hybridMrr: scores(lexicalTest, chosen.ranked).mrr,
          vectorMrr: scores(lexicalTest, vectorOnly).mrr,
        },
        floor: floorAt(chosenFloor, test.ans, test.unans, chosen.ranked),
      },
      tuneFloorSweep: tuneFloors,
      latencyMs: {
        p50: round([...latency].sort((a, b) => a - b)[Math.floor(latency.length / 2)] ?? 0),
        p95: round([...latency].sort((a, b) => a - b)[Math.ceil(latency.length * 0.95) - 1] ?? 0),
      },
    };

    const fmt = (name: string, s: ReturnType<typeof scores>) =>
      `${name.padEnd(26)} R@1 ${String(s.recall['@1'])}  R@3 ${String(s.recall['@3'])}  R@8 ${String(s.recall['@8'])}  MRR ${String(s.mrr)} [${s.mrrCi95.join(', ')}]  chunk@1 ${String(s.chunkHit['@1'])}  chunk@3 ${String(s.chunkHit['@3'])}`;
    const lines = [
      `Retrieval eval: ${String(files.length)} documents, ${String(chunkTotal)} chunks; tune ${String(tune.ans.length)}+${String(tune.unans.length)} / test ${String(test.ans.length)}+${String(test.unans.length)} queries (answerable+unanswerable)`,
      `chosen on tune: text weight ${String(chosen.weight)}, query instruction ${String(chosen.instructed)}, floor ${String(chosenFloor)} (code defaults: ${String(TEXT_WEIGHT)}, false, ${String(DEFAULT_MIN_SCORE)})`,
      'HELD-OUT TEST (95 % bootstrap CI on MRR):',
      fmt('  hybrid (chosen)', report.test.hybrid),
      fmt('  vector only', report.test.vectorOnly),
      fmt('  text only', report.test.textOnly),
      `  lexical subset (n=${String(lexicalTest.length)}): hybrid MRR ${String(report.test.lexicalSubset.hybridMrr)}, vector MRR ${String(report.test.lexicalSubset.vectorMrr)}`,
      `  floor ${String(chosenFloor)}: answerable recall@8 ${String(report.test.floor.answerableRecallAt8)}, unanswerable rejected ${report.test.floor.unanswerableRejected} (hard negatives ${report.test.floor.hardNegativesRejected})`,
      `  misses @8: ${report.test.hybrid.misses.join(', ') || 'none'}`,
      `search latency (local model, incl. query embedding): p50 ${String(report.latencyMs.p50)} ms, p95 ${String(report.latencyMs.p95)} ms`,
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`);
    if (writeBaseline) {
      writeFileSync(join(DIR, 'baseline.json'), `${JSON.stringify(report, null, 2)}\n`);
      process.stdout.write('baseline.json updated\n');
    }
    await index.close();
  } finally {
    await model.close();
    await markdownSanitiser.close();
    await mongo.close();
    await replSet.stop();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
