import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import { DEFAULT_KB_CONFIG, type KbConfig } from '../../config/kb-config.js';
import type { Bind } from '../../http/contract-route.js';
import { JobQueue } from '../../infra/jobs/queue.js';
import type { SystemEventBus } from '../../infra/mongo/system-events.js';
import { JobRunner, type RunnerOptions } from '../../infra/jobs/runner.js';
import type { AuditService } from '../audit/service.js';
import { createEmbeddingProvider } from './embeddings/factory.js';
import { EMBEDDING_DIMENSIONS, type EmbeddingProvider } from './embeddings/provider.js';
import type { KbEventSink } from './events.js';
import { createIngestHandler, KB_INGEST_JOB, KB_INGEST_RETRY } from './ingest/pipeline.js';
import { KbRepository } from './repository.js';
import { KbSearchService } from './retrieval/search.js';
import { BruteForceVectorIndex } from './retrieval/vector-index.js';
import { registerKbRoutes } from './router.js';
import { KbService } from './service.js';

export interface KbComposeOptions {
  config?: KbConfig;
  /** Injected provider (tests: stubs, a shared local model); defaults to the configured one. */
  embeddings?: EmbeddingProvider;
  /** Realtime sink (Phase 3 outbox); defaults to a debug-log sink. */
  events?: KbEventSink;
  /** Shared queue/runner from the composition root; created here when absent. */
  queue?: JobQueue;
  runner?: JobRunner;
  runnerOptions?: RunnerOptions;
  /** Search similarity floor override (evals). */
  minScore?: number;
  /** Editor previews per member per minute (tests). */
  previewsPerMinute?: number;
  /** Platform-wide daily embedding cap override (tests); default DEFAULT_PLATFORM_DAILY_EMBEDDINGS. */
  platformDailyEmbeddings?: number;
}

export interface KbModule {
  service: KbService;
  search: KbSearchService;
  repo: KbRepository;
  queue: JobQueue;
  runner: JobRunner;
  embeddings: EmbeddingProvider;
  index: BruteForceVectorIndex;
  register(bind: Bind): void;
  /** Creates the KB collections and indexes (awaited at startup before `start`). */
  ready(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

/** Builds the knowledge base module (Phase 4) from infrastructure handles. */
export function composeKb(deps: {
  mongo: Connection;
  logger: Logger;
  audit: AuditService;
  /** Cluster-wide signals: a deleted workspace's vector matrix is dropped at once (L5). */
  systemEvents?: SystemEventBus;
  /** The account charged for a workspace: its daily embedding slice (release fixes). */
  ownerOf?: (ws: WorkspaceId) => Promise<string | null>;
  options?: KbComposeOptions;
}): KbModule {
  const opts = deps.options ?? {};
  const config = opts.config ?? DEFAULT_KB_CONFIG;
  const logger = deps.logger.child({ module: 'kb' });
  const ownsEmbeddings = !opts.embeddings;
  const embeddings = opts.embeddings ?? createEmbeddingProvider(config.embeddings, logger);
  const events: KbEventSink = opts.events ?? {
    publish: (workspaceId, event) => {
      logger.debug({ workspaceId, event }, 'kb event (realtime stream not wired for KB yet)');
      return Promise.resolve();
    },
  };
  const queue =
    opts.queue ?? new JobQueue(deps.mongo, { retryPolicies: { [KB_INGEST_JOB]: KB_INGEST_RETRY } });
  const ownsRunner = !opts.runner;
  const runner =
    opts.runner ??
    new JobRunner(queue, deps.logger, {
      concurrency: config.jobsConcurrency,
      ...opts.runnerOptions,
    });
  const repo = new KbRepository(deps.mongo);
  const index = new BruteForceVectorIndex({
    maxBytes: config.vectorCacheBytes,
    dims: EMBEDDING_DIMENSIONS,
  });
  deps.systemEvents?.subscribe((e) => {
    if (e.type === 'workspace.deleted') index.evict(e.workspaceId);
  });
  const search = new KbSearchService(repo, embeddings, index, opts.minScore);
  const service = new KbService({
    repo,
    queue,
    audit: deps.audit,
    events,
    embeddings,
    maxChunksPerWorkspace: config.maxChunksPerWorkspace,
    dailyEmbeddingQuota: config.dailyEmbeddingQuota,
  });
  runner.register(
    KB_INGEST_JOB,
    createIngestHandler({
      repo,
      embeddings,
      events,
      logger,
      maxChunksPerWorkspace: config.maxChunksPerWorkspace,
      dailyEmbeddingQuota: config.dailyEmbeddingQuota,
      connection: deps.mongo,
      ...(config.ownerDailyEmbeddings !== undefined
        ? { ownerDailyEmbeddings: config.ownerDailyEmbeddings }
        : {}),
      ...((opts.platformDailyEmbeddings ?? config.platformDailyEmbeddings) !== undefined
        ? {
            platformDailyEmbeddings: opts.platformDailyEmbeddings ?? config.platformDailyEmbeddings,
          }
        : {}),
      ...(deps.ownerOf ? { ownerOf: deps.ownerOf } : {}),
    }),
  );

  return {
    service,
    search,
    repo,
    queue,
    runner,
    embeddings,
    index,
    register: (bind) => {
      registerKbRoutes(bind, service, search, {
        ...(opts.previewsPerMinute ? { previewsPerMinute: opts.previewsPerMinute } : {}),
      });
    },
    // autoIndex is off in production; the text index is required by `$text` search.
    ready: () => repo.ensureIndexes(),
    start: () => {
      if (ownsRunner) runner.start();
    },
    stop: async () => {
      if (ownsRunner) await runner.stop();
      await index.close();
      if (ownsEmbeddings) await embeddings.close();
    },
  };
}
