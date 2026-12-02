import type { Kysely } from 'kysely';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Bind } from '../../http/contract-route.js';
import type { Clock } from '../../infra/clock.js';
import { SafeHttpClient } from '../../infra/http/safe-http-client.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import type { JobRunner } from '../../infra/jobs/runner.js';
import type { Mailer } from '../../infra/mail/mailer.js';
import { mailPauseModel } from '../../infra/mail/mail-pauses.js';
import { integrationsModels } from '../../infra/mongo/models/integrations.js';
import { registerOutboxJobHook, WEBHOOK_FANOUT_JOB } from '../../infra/mongo/outbox.js';
import type { Database } from '../../infra/mysql/db.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { SecretBox, type EncryptionKey } from '../../infra/security/encryption.js';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { PermanentJobError } from '../../infra/jobs/queue.js';
import type { AuditService } from '../audit/service.js';
import { csatKey } from '../analytics/csat-token.js';
import { registerAnalyticsRoutes } from '../analytics/router.js';
import {
  ANALYTICS_ROLLUP_JOB,
  ANALYTICS_SCHEDULE_JOB,
  AnalyticsService,
  type AnalyticsServiceDeps,
  CSAT_REQUEST_JOB,
  ROLLUP_INTERVAL_MS,
} from '../analytics/service.js';
import { analyticsSystemRepository } from '../analytics/system-repository.js';
import { registerWebhookRoutes } from '../webhooks/router.js';
import { WEBHOOK_DELIVER_JOB, WebhooksService, type WebhookLimits } from '../webhooks/service.js';
import type { WorkspacesService } from '../workspaces/service.js';

export interface IntegrationsComposeOptions {
  /** Injected HTTP client (tests allow a local receiver); defaults to the SSRF-safe client. */
  http?: SafeHttpClient;
  webhookLimits?: Partial<WebhookLimits>;
  random?: () => number;
  csatPerMinute?: number;
}

export interface IntegrationsModule {
  webhooks: WebhooksService;
  analytics: AnalyticsService;
  register(bind: Bind): void;
  ready(): Promise<void>;
  start(): void;
}

/** Phase 6: outbound webhooks and analytics, on the shared job queue and runner. */
export function composeIntegrations(deps: {
  /** Threading of the CSAT survey into the ticket's conversation (TicketingModule). */
  mailThreading?: AnalyticsServiceDeps['threading'];
  db: Kysely<Database>;
  mongo: Connection;
  logger: Logger;
  audit: AuditService;
  workspaces: WorkspacesService;
  mailer: Mailer;
  quotas: QuotaStore;
  queue: JobQueue;
  runner: JobRunner;
  clock: Clock;
  appBaseUrl: string;
  accessTokenSecret: string;
  previousAccessTokenSecret?: string | undefined;
  encryptionKeys: readonly EncryptionKey[];
  production: boolean;
  /** False for ROLE=http: no scheduler is started. */
  runJobs: boolean;
  options?: IntegrationsComposeOptions;
}): IntegrationsModule {
  const opts = deps.options ?? {};
  const logger = deps.logger.child({ module: 'integrations' });
  const http =
    opts.http ?? new SafeHttpClient({ allowHttp: !deps.production, defaultTimeoutMs: 10_000 });
  const webhooks = new WebhooksService({
    db: deps.db,
    connection: deps.mongo,
    queue: deps.queue,
    http,
    secrets: new SecretBox(deps.encryptionKeys),
    audit: deps.audit,
    quotas: deps.quotas,
    mailer: deps.mailer,
    workspaces: deps.workspaces,
    clock: deps.clock,
    logger,
    ...(opts.webhookLimits ? { limits: opts.webhookLimits } : {}),
    ...(opts.random ? { random: opts.random } : {}),
  });
  const analytics = new AnalyticsService({
    connection: deps.mongo,
    queue: deps.queue,
    mailer: deps.mailer,
    workspaces: deps.workspaces,
    audit: deps.audit,
    clock: deps.clock,
    logger,
    appBaseUrl: deps.appBaseUrl,
    // CSAT links survive an access-secret rotation: the previous secret still verifies (L3).
    csatKeys: [
      deps.accessTokenSecret,
      ...(deps.previousAccessTokenSecret ? [deps.previousAccessTokenSecret] : []),
    ].map(csatKey),
    quotas: deps.quotas,
    ...(deps.mailThreading ? { threading: deps.mailThreading } : {}),
  });

  const workspaceOf = (id: string | null) => {
    if (!id) throw new PermanentJobError('job without a workspace');
    return id;
  };
  deps.runner.register(WEBHOOK_FANOUT_JOB, async (job) => {
    const from = Number(job.payload['fromSeq']);
    const to = Number(job.payload['toSeq']);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) {
      throw new PermanentJobError('invalid webhook.fanout payload');
    }
    await webhooks.fanout(workspaceOf(job.workspaceId), from, to);
  });
  deps.runner.register(WEBHOOK_DELIVER_JOB, async (job) => {
    await webhooks.deliver(job, workspaceOf(job.workspaceId));
  });
  deps.runner.register(ANALYTICS_ROLLUP_JOB, async (job) => {
    await analytics.rollup(workspaceOf(job.workspaceId), job.payload);
  });
  deps.runner.register(CSAT_REQUEST_JOB, async (job) => {
    const ticketId = typeof job.payload['ticketId'] === 'string' ? job.payload['ticketId'] : '';
    await analytics.sendSurvey(workspaceOf(job.workspaceId), ticketId);
  });
  const slot = (t: number) => Math.floor(t / ROLLUP_INTERVAL_MS);
  const scheduleJob = (at: number) => ({
    type: ANALYTICS_SCHEDULE_JOB,
    workspaceId: null,
    payload: { slot: slot(at) },
    runAt: new Date(slot(at) * ROLLUP_INTERVAL_MS),
    priorityClass: 'bulk' as const,
    maxAttempts: 3,
    idempotencyKey: `an:sched:${String(slot(at))}`,
  });
  // System job: rolls up every workspace with events since the previous slot, then reschedules.
  deps.runner.register(ANALYTICS_SCHEDULE_JOB, async (job) => {
    const s = Number(job.payload['slot']);
    // After a pause (a sleeping free instance, a stopped worker) catch up in ONE run: roll up
    // everything active since the missed slot and schedule the next slot after now, instead of
    // replaying every missed 15-minute slot back to back.
    const current = slot(deps.clock.now().getTime());
    const since = new Date((s - 1) * ROLLUP_INTERVAL_MS - 5 * 60_000);
    const workspaces = await analyticsSystemRepository.activeWorkspaces(deps.mongo, since);
    for (const ws of workspaces) await analytics.enqueueRollup(ws, null, `slot:${String(current)}`);
    await deps.queue.enqueueSystem(scheduleJob((Math.max(s, current) + 1) * ROLLUP_INTERVAL_MS));
  });

  // Outbox hook: resolving an email ticket queues its CSAT survey in the same transaction.
  registerOutboxJobHook('csat', (ws, events) => AnalyticsService.csatJobs(ws, events));

  return {
    webhooks,
    analytics,
    register: (bind) => {
      registerWebhookRoutes(bind, webhooks);
      registerAnalyticsRoutes(bind, analytics, {
        ...(opts.csatPerMinute ? { csatPerMinute: opts.csatPerMinute } : {}),
      });
    },
    ready: async () => {
      const m = integrationsModels(deps.mongo);
      await ensureIndexes(deps.mongo, [
        m.deliveries,
        m.analyticsDays,
        m.analyticsSettings,
        mailPauseModel(deps.mongo),
      ] as unknown as never[]);
    },
    start: () => {
      if (!deps.runJobs) return;
      deps.queue.enqueueSystem(scheduleJob(deps.clock.now().getTime())).catch((err: unknown) => {
        logger.warn({ err }, 'could not schedule the analytics rollup');
      });
    },
  };
}
