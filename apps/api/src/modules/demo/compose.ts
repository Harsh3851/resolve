import type { AiProvider } from '@resolve/shared';
import type { RequestHandler } from 'express';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Bind } from '../../http/contract-route.js';
import type { Clock } from '../../infra/clock.js';
import { PermanentJobError, type JobQueue } from '../../infra/jobs/queue.js';
import type { JobRunner } from '../../infra/jobs/runner.js';
import type { SystemEventBus } from '../../infra/mongo/system-events.js';
import type { MysqlDb } from '../../infra/mysql/db.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import type { AiSettingsService } from '../ai/settings.js';
import type { AnalyticsService } from '../analytics/service.js';
import type { AuditService } from '../audit/service.js';
import type { AuthService } from '../auth/service.js';
import type { EmbeddingProvider } from '../kb/embeddings/provider.js';
import type { SlaService } from '../sla/service.js';
import type { TicketsService } from '../tickets/service.js';
import type { WidgetService } from '../widget/service.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { demoLimitsFromEnv, type DemoLimits } from './config.js';
import { DemoGate } from './gate.js';
import { DemoRepository } from './repository.js';
import { registerDemoRoutes } from './router.js';
import { DEMO_EXPIRE_JOB, DEMO_SWEEP_JOB, DemoService } from './service.js';
import { DemoSystemRepository } from './system-repository.js';

/*
 * Composition of the demo module in two steps, because its controls wrap other modules:
 * 1. `createDemoGate` (before the other modules): the registry, the request guard, and the
 *    wrappers the composition root puts around the mailer, the outbound HTTP clients, the AI
 *    providers and the AI budget store.
 * 2. `composeDemo` (after them): the service (create, seed, purge), routes and jobs.
 */

export interface DemoComposeOptions {
  /** Limit overrides (tests); defaults come from the environment (`DEMO_*`) or the defaults. */
  limits?: Partial<DemoLimits>;
  /** In-process limit on POST /demo/sessions per client network and minute (default 10). */
  perIpPerMinute?: number;
}

export function createDemoGate(deps: {
  mongo: Connection;
  db: MysqlDb;
  quotas: QuotaStore;
  clock: Clock;
  audit: AuditService;
  logger: Logger;
  providerBudgets: Readonly<Record<AiProvider, number>>;
  providerTokenBudgets: Readonly<Partial<Record<AiProvider, number>>>;
  options?: DemoComposeOptions;
}): { gate: DemoGate; sys: DemoSystemRepository } {
  const limits: DemoLimits = { ...demoLimitsFromEnv(process.env), ...deps.options?.limits };
  const sys = new DemoSystemRepository(deps.mongo, deps.db);
  const gate = new DemoGate({
    repo: sys,
    limits,
    quotas: deps.quotas,
    clock: deps.clock,
    audit: deps.audit,
    logger: deps.logger.child({ module: 'demo' }),
    providerBudgets: deps.providerBudgets,
    providerTokenBudgets: deps.providerTokenBudgets,
  });
  return { gate, sys };
}

export interface DemoModule {
  gate: DemoGate;
  service: DemoService;
  repo: DemoRepository;
  sys: DemoSystemRepository;
  register(bind: Bind): void;
  ready(): Promise<void>;
  start(): void;
}

export function composeDemo(deps: {
  gate: DemoGate;
  sys: DemoSystemRepository;
  mongo: Connection;
  db: MysqlDb;
  clock: Clock;
  quotas: QuotaStore;
  queue: JobQueue;
  runner: JobRunner;
  auth: AuthService;
  workspaces: WorkspacesService;
  sla: SlaService;
  aiSettings: AiSettingsService;
  widget: WidgetService;
  analytics: AnalyticsService;
  tickets: TicketsService;
  embeddings: EmbeddingProvider;
  events: SystemEventBus;
  audit: AuditService;
  logger: Logger;
  appBaseUrl: string;
  originCheck: RequestHandler;
  /** False for ROLE=http: no recurring sweep is scheduled from this process. */
  runJobs: boolean;
  options?: DemoComposeOptions;
}): DemoModule {
  const logger = deps.logger.child({ module: 'demo' });
  const { gate, sys } = deps;
  const limits = gate.limits;
  const repo = new DemoRepository(deps.mongo, deps.db);
  const service = new DemoService({ ...deps, limits, repo, sys, logger });

  deps.runner.register(DEMO_EXPIRE_JOB, async (job) => {
    const sessionId = job.payload['sessionId'];
    if (typeof sessionId !== 'string') throw new PermanentJobError('invalid demo.expire payload');
    await service.expire(sessionId);
  });

  const slot = (at: number) => Math.floor(at / limits.sweepIntervalMs);
  const sweepJob = (at: number) => ({
    type: DEMO_SWEEP_JOB,
    workspaceId: null,
    payload: { slot: slot(at) },
    runAt: new Date(slot(at) * limits.sweepIntervalMs),
    priorityClass: 'bulk' as const,
    maxAttempts: 3,
    idempotencyKey: `demo.sweep:${String(slot(at))}`,
  });
  // Recurring system job (one per slot cluster-wide); the next slot is queued before sweeping,
  // so a failing sweep never stops the schedule.
  deps.runner.register(DEMO_SWEEP_JOB, async () => {
    const next = (slot(deps.clock.now().getTime()) + 1) * limits.sweepIntervalMs;
    await deps.queue.enqueueSystem(sweepJob(next));
    const { purged, orphans } = await service.sweep();
    if (purged + orphans > 0) logger.info({ purged, orphans }, 'demo sweep');
  });

  return {
    gate,
    service,
    repo,
    sys,
    register: (bind) => {
      registerDemoRoutes(bind, service, {
        originCheck: deps.originCheck,
        ...(deps.options?.perIpPerMinute ? { perIpPerMinute: deps.options.perIpPerMinute } : {}),
      });
    },
    ready: async () => {
      await sys.ensureIndexes();
      await repo.ensureIndexes();
    },
    start: () => {
      if (!limits.enabled) return;
      service.warm();
      if (!deps.runJobs) return;
      deps.queue.enqueueSystem(sweepJob(deps.clock.now().getTime())).catch((err: unknown) => {
        logger.warn({ err }, 'could not schedule the demo sweep');
      });
    },
  };
}
