import { buildOpenApiDocument, type ApiContract } from '@resolve/shared';
import { Router } from 'express';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Config } from './config/config.js';
import type { RawRoute } from './http/app.js';
import { API_PREFIX, createBinder } from './http/contract-route.js';
import {
  createAuthLimiters,
  DEFAULT_AUTH_LIMITS,
  scaleAuthLimits,
  type AuthLimits,
} from './http/middleware/auth-limits.js';
import { createAuthGuards, requireAllowedOrigin } from './http/middleware/auth.js';
import { BackgroundTasks } from './infra/background.js';
import {
  DEFAULT_MAIL_LIMITS,
  GuardedMailer,
  type MailLimits,
} from './infra/mail/guarded-mailer.js';
import { createMailer, type Mailer } from './infra/mail/mailer.js';
import { MailPauses } from './infra/mail/mail-pauses.js';
import { operatorGate, registerOpsRoutes } from './modules/ops/router.js';
import { createOpsAlerter } from './observability/alerts.js';
import {
  createStorageGovernance,
  type StorageGovernance,
  type StorageGovernanceOptions,
} from './infra/storage/governance.js';
import { PlatformStorageFullError } from './infra/storage/storage-quota.js';
import { EdgeUsageMonitor, type EdgeUsageOptions } from './observability/edge-usage.js';
import { RetentionSweeper, type RetentionPolicy } from './infra/retention/sweeper.js';
import { mailTemplates } from './infra/mail/templates.js';
import { createMongoQuotaStore } from './infra/mongo/quota-store.js';
import type { QuotaStore } from './infra/quota/quota-store.js';
import { createSystemEventBus, type SystemEventBus } from './infra/mongo/system-events.js';
import type { MysqlDb } from './infra/mysql/db.js';
import { PasswordHasher } from './infra/security/passwords.js';
import { runInTenant, toWorkspaceId } from './infra/tenancy/context.js';
import { registerApiKeyRoutes } from './modules/api-keys/router.js';
import { ApiKeysService } from './modules/api-keys/service.js';
import { registerAuditRoutes } from './modules/audit/router.js';
import { AuditService } from './modules/audit/service.js';
import { AccessTokens } from './modules/auth/access-tokens.js';
import { CredentialsService } from './modules/auth/credentials.js';
import { IdentityCache } from './modules/auth/identity-cache.js';
import { registerAuthRoutes } from './modules/auth/router.js';
import { KnownNetworks } from './modules/auth/known-networks.js';
import { AuthService } from './modules/auth/service.js';
import {
  DEFAULT_INVITE_LIMITS,
  InvitesService,
  type InviteLimits,
} from './modules/workspaces/invites.service.js';
import { registerWorkspaceRoutes } from './modules/workspaces/router.js';
import {
  registerStorageUsageRoutes,
  StorageUsageService,
} from './modules/workspaces/storage-usage.js';
import { WorkspacesService } from './modules/workspaces/service.js';
import {
  composeAi,
  kbPortFromModule,
  providersFromConfig,
  type AiComposeOptions,
  type AiModule,
} from './modules/ai/compose.js';
import {
  enqueueChatOnMessage,
  enqueueIdleOnAnswer,
  enqueueTriageOnMessage,
} from './modules/ai/jobs.js';
import { DEFAULT_AI_CONFIG } from './config/ai-config.js';
import { systemClock } from './infra/clock.js';
import { SafeHttpClient } from './infra/http/safe-http-client.js';
import {
  composeDemo,
  createDemoGate,
  type DemoComposeOptions,
  type DemoModule,
} from './modules/demo/compose.js';
import {
  composeIntegrations,
  type IntegrationsComposeOptions,
  type IntegrationsModule,
} from './modules/integrations/compose.js';
import { composeKb, type KbComposeOptions, type KbModule } from './modules/kb/compose.js';
import { kbPlatformSystemRepository } from './modules/kb/system-repository.js';
import { composeNotifications, type NotificationsModule } from './modules/notifications/compose.js';
import type { NotificationLimits } from './modules/notifications/router.js';
import { streamOpensPerMinute } from './modules/realtime/router.js';
import {
  composeTicketing,
  type TicketingComposeOptions,
  type TicketingModule,
} from './modules/tickets/compose.js';
import {
  composeWidget,
  type WidgetComposeOptions,
  type WidgetModule,
} from './modules/widget/compose.js';

export interface ComposeOptions {
  config: Pick<Config, 'env' | 'corsOrigins' | 'appBaseUrl' | 'auth' | 'mail'> & {
    /** Recipient of operator alerts (budget/abuse, FC2-L2). */
    alertEmail?: string | undefined;
    /** Named operator tokens (label + SHA-256) for /api/v1/ops (ADR-0018). */
    operatorTokens?: readonly { label: string; sha256: string }[];
    mailLimits?: Config['mailLimits'];
    authRateLimitScale?: number;
  };
  logger: Logger;
  version: string;
  mysql: MysqlDb;
  mongo: Connection;
  /** Defaults to the configured transport. */
  mailer?: Mailer;
  passwords?: PasswordHasher;
  authLimits?: Partial<AuthLimits>;
  /** Overrides for the abuse controls (tests); production uses the defaults + config. */
  mailLimits?: Partial<MailLimits>;
  inviteLimits?: Partial<InviteLimits>;
  /** Durable shared counters; defaults to the Mongo-backed store on `mongo`. */
  quotas?: QuotaStore;
  cacheTtlMs?: number;
  /** Knowledge base wiring (config, embeddings provider, shared job queue/runner). */
  kb?: KbComposeOptions;
  /** Tickets, inbound/outbound mail, SLA and realtime wiring (Phase 3). */
  ticketing?: TicketingComposeOptions;
  /** AI providers, triage, drafts and agent tools (Phase 5). */
  ai?: AiComposeOptions;
  /** Outbound webhooks and analytics (Phase 6; tests inject the HTTP client and limits). */
  integrations?: IntegrationsComposeOptions;
  /** Chat widget limits (Phase 7; tests). */
  widget?: WidgetComposeOptions;
  /** Live demo limits (Phase 9; tests); production reads `DEMO_*` from the environment. */
  demo?: DemoComposeOptions;
  /** Notification centre rate limits (ADR-0024; tests). */
  notifications?: Partial<NotificationLimits>;
  /**
   * Storage governance (release security RS-H2): per-workspace byte quotas and the platform
   * guard. Off when omitted (tests); main.ts always passes the configured limits.
   */
  storage?: StorageGovernanceOptions;
  /** Pages Functions daily quota monitor (release security RS-M5); production behind the proxy. */
  edgeUsage?: EdgeUsageOptions;
  /**
   * Daily retention sweep (release security RS-M3): purge of soft-deleted workspaces after the
   * grace period, expired tokens, dead jobs. Off when omitted (tests); main.ts turns it on.
   */
  retention?: Partial<RetentionPolicy>;
}

export interface ComposedApi {
  rawRoutes: RawRoute[];
  routes: RawRoute[];
  /** operationIds of every mounted contract (tests assert it equals CONTRACTS). */
  boundOperations: ReadonlySet<string>;
  services: {
    auth: AuthService;
    workspaces: WorkspacesService;
    invites: InvitesService;
    apiKeys: ApiKeysService;
    audit: AuditService;
  };
  cache: IdentityCache;
  events: SystemEventBus;
  background: BackgroundTasks;
  kb: KbModule;
  ticketing: TicketingModule;
  ai: AiModule;
  integrations: IntegrationsModule;
  widget: WidgetModule;
  demo: DemoModule;
  notifications: NotificationsModule;
  /** Storage quotas and the platform guard; null when not configured (tests). */
  storage: StorageGovernance | null;
  /** Counts proxied requests per UTC day (pass `count` to createApp's onEdgeRequest). */
  edgeUsage: EdgeUsageMonitor | null;
  /** The retention sweeper; null when not configured (tests build their own). */
  retention: RetentionSweeper | null;
  /**
   * Creates every module's Mongo collections and indexes (unique/idempotency indexes included).
   * Await it after Mongo has connected and before `start` and listening; it rejects on failure.
   */
  init(): Promise<void>;
  /** Starts the system-event stream, realtime and job runners (after `init`). */
  start(): void;
  /** Stops the stream and waits for background work. */
  stop(): Promise<void>;
}

/** Composition root: builds services, guards and routers from infrastructure handles. */
export function composeApi(opts: ComposeOptions): ComposedApi {
  const { config, logger, mysql: db } = opts;
  const quotas = opts.quotas ?? createMongoQuotaStore(opts.mongo);
  const tokens = new AccessTokens(
    config.auth.accessTokenSecret,
    config.auth.accessTokenPreviousSecret,
  );
  const audit = new AuditService(db);
  const aiConfig = opts.ai?.config ?? DEFAULT_AI_CONFIG;
  // Live demo controls (Phase 9) wrap the mailer, outbound HTTP and the AI providers below.
  const demoGate = createDemoGate({
    mongo: opts.mongo,
    db,
    quotas,
    clock: opts.ticketing?.clock ?? systemClock,
    audit,
    logger,
    providerBudgets: aiConfig.dailyBudgets,
    providerTokenBudgets: aiConfig.dailyTokenBudgets ?? {},
    ...(opts.demo ? { options: opts.demo } : {}),
  });
  // Every transport sits behind the per-recipient caps and the daily budget (review H1).
  // Operator kill switch for outbound mail (Phase 3 final check FC-M1).
  const mailPauses = new MailPauses(opts.mongo);
  const transport = opts.mailer ?? createMailer(config.mail, logger);
  const opsAlert = createOpsAlerter({
    to: config.alertEmail,
    mailer: transport,
    logger,
    env: config.env,
  });
  const mailer = demoGate.gate.wrapMailer(
    new GuardedMailer(
      transport,
      quotas,
      { ...DEFAULT_MAIL_LIMITS, ...config.mailLimits, ...opts.mailLimits },
      logger,
      mailPauses,
      // Budget/abuse alerts reach a human (FC2-L2), through the raw transport.
      opsAlert,
    ),
  );
  const knownNetworks = new KnownNetworks(quotas);
  const passwords = opts.passwords ?? new PasswordHasher();
  const background = new BackgroundTasks(logger);
  const cache = new IdentityCache(opts.cacheTtlMs);
  const events = createSystemEventBus(opts.mongo, logger);
  events.subscribe((e) => {
    cache.apply(e);
  });

  const credentials = new CredentialsService(db, passwords);
  const apiKeys = new ApiKeysService(db, audit, cache, events, logger);
  const workspaces = new WorkspacesService(db, credentials, audit, cache, events, apiKeys);
  // Storage governance (RS-H2): every insert into a charged collection is reserved against the
  // workspace's tier quota; near the platform limit new tenants are refused.
  const storage = opts.storage
    ? createStorageGovernance({
        connection: opts.mongo,
        profile: (ws) => workspaces.storageProfile(ws),
        logger,
        alert: opsAlert,
        options: opts.storage,
      })
    : null;
  const retention = opts.retention
    ? new RetentionSweeper(
        {
          connection: opts.mongo,
          db,
          logger,
          // Tickets deleted more than the restore window ago (the ticketing module is composed
          // below; the sweep only runs later, after start).
          purgeTrashedTickets: (deletedBefore) => ticketing.trash.purgeExpired(deletedBefore),
          sweepAttachmentOrphans: (now) => ticketing.attachments.sweepOrphans(now),
          ...(storage ? { forgetStorage: (ws: string) => storage.quota.forget(ws) } : {}),
          onPurged: (ws) => {
            storage?.quota.forgetTier(ws);
            void audit
              .record({
                action: 'workspace.purged',
                workspaceId: ws,
                actor: { type: 'system' },
                target: { type: 'workspace', id: ws },
              })
              .catch((err: unknown) => {
                logger.warn({ err, workspaceId: ws }, 'purge audit entry not written');
              });
          },
        },
        opts.retention,
      )
    : null;
  const edgeUsage = opts.edgeUsage
    ? new EdgeUsageMonitor(opts.mongo, opts.edgeUsage, logger, opsAlert)
    : null;
  if (storage) {
    workspaces.setAdmissionCheck(() => {
      if (!storage.guard.admitsNewTenants()) throw new PlatformStorageFullError();
    });
  }
  const auth = new AuthService({
    db,
    credentials,
    tokens,
    csrfSecret: config.auth.csrfSecret,
    mailer,
    background,
    audit,
    cache,
    events,
    appBaseUrl: config.appBaseUrl,
    logger,
    provisionWorkspace: (trx, ownerId, name, meta) =>
      workspaces.provision(trx, ownerId, name, meta),
    listWorkspaces: (userId) => workspaces.summariesForUser(userId),
    revokeUserApiKeys: (trx, userId, meta) => apiKeys.revokeAllKeysOfUser(trx, userId, meta),
    // Account deletion, workspace side (RS-M3).
    prepareAccountDeletion: (trx, userId, meta, now) =>
      workspaces.prepareAccountDeletion(trx, userId, meta, now),
    forgetAccountCounters: async (userId) => {
      await kbPlatformSystemRepository.deleteOwnerCounters(opts.mongo, [userId]);
      await storage?.quota.dropOwner(userId);
      // The account's notification feeds (ADR-0024; the module is composed below).
      await notifications.forgetUser(userId);
    },
    publishApiKeysRevoked: (keys) => apiKeys.publishRevoked(keys),
    // RL5 follow-up: owners learn which integrations a member's password reset cut off.
    notifyKeysRevokedByReset: async (keys) => {
      const perWorkspace = new Map<string, number>();
      for (const k of keys)
        perWorkspace.set(k.workspaceId, (perWorkspace.get(k.workspaceId) ?? 0) + 1);
      for (const [workspaceId, count] of perWorkspace) {
        const contacts = await workspaces.ownerContacts(workspaceId);
        for (const email of contacts?.emails ?? []) {
          try {
            await mailer.send(
              mailTemplates.apiKeysRevokedByReset(email, contacts?.name ?? '', count),
            );
          } catch (err) {
            logger.warn({ err, workspaceId }, 'owner notice about revoked API keys not sent');
          }
        }
      }
    },
    knownNetworks,
    // A renamed member is renamed live on the dashboards of each of their workspaces.
    onProfileChanged: async (userId, displayName) => {
      for (const w of await workspaces.summariesForUser(userId)) {
        const workspaceId = toWorkspaceId(w.id);
        try {
          await runInTenant({ workspaceId }, () =>
            ticketing.publisher.publish(
              'member.updated',
              { userId, displayName },
              { type: 'user', id: userId },
            ),
          );
        } catch (err) {
          logger.warn({ err, workspaceId }, 'member.updated event not published');
        }
      }
    },
  });
  const invites = new InvitesService(
    db,
    auth,
    audit,
    events,
    mailer,
    config.appBaseUrl,
    logger,
    quotas,
    { ...DEFAULT_INVITE_LIMITS, ...opts.inviteLimits },
  );

  const limiters = createAuthLimiters(
    scaleAuthLimits({ ...DEFAULT_AUTH_LIMITS, ...opts.authLimits }, config.authRateLimitScale ?? 1),
    {
      isKnownNetwork: async (email, ip) => {
        try {
          return await knownNetworks.isKnown(email, ip);
        } catch (err) {
          logger.warn({ err }, 'known-network lookup failed; applying the account limit');
          return false;
        }
      },
    },
  );
  const guards = createAuthGuards({ tokens, auth, apiKeys, workspaces });
  // Paths are matched exactly (case and trailing slash): one spelling per route.
  const router = Router({ caseSensitive: true, strict: true });
  // Demo accounts are recognised on the account itself (their reserved address).
  demoGate.gate.useAccountLookup(async (id) => {
    const user = await auth.findUser(id);
    return user ? { email: user.email } : undefined;
  });
  const bound = new Set<string>();
  const binderDeps = {
    guards,
    principalLimiter: limiters.principal,
    workspaceLimiter: limiters.workspace,
    originCheck: requireAllowedOrigin(config.corsOrigins),
    // The live demo's containment runs on every authenticated route (Phase 9, RS-H1).
    contractGuard: (contract: ApiContract) => demoGate.gate.contractGuard(contract),
  };
  const bind = createBinder(router, binderDeps, bound);
  registerAuthRoutes(bind, auth, limiters);
  registerWorkspaceRoutes(bind, workspaces, invites, auth, limiters);
  registerStorageUsageRoutes(bind, new StorageUsageService({ storage }));
  registerApiKeyRoutes(bind, apiKeys);
  registerAuditRoutes(bind, audit);
  // The operator gate runs before validation and limiters: no token, always 404 (review L2).
  router.use('/ops', operatorGate(config.operatorTokens ?? []));
  registerOpsRoutes(bind, { pauses: mailPauses, audit });
  // The widget is composed last; earlier modules read it lazily.
  const widgetRef: { current: WidgetModule | null } = { current: null };
  const ticketing = composeTicketing({
    mongo: opts.mongo,
    db,
    logger,
    audit,
    workspaces,
    systemEvents: events,
    mailer,
    mailFrom: config.mail.from,
    appBaseUrl: config.appBaseUrl,
    binder: binderDeps,
    bound,
    // Every stored customer message enqueues AI triage in its own transaction (Phase 5).
    // AI-first widget chat (ADR-0019): answer job + watchdog with the visitor message, and the
    // assumed-resolution check with each AI answer.
    options: {
      onCustomerMessage: enqueueTriageOnMessage,
      onAiChatMessage: enqueueChatOnMessage,
      onAiAnswer: enqueueIdleOnAnswer,
      // The assistant name stored on AI-authored lines (widget settings, read lazily).
      aiAssistantName: async (ws) =>
        (await widgetRef.current?.service.assistantName(toWorkspaceId(ws))) ?? null,
      // The test-only scale lifts the stream-open allowance with the other per-user limits.
      sseReconnectsPerMinute: streamOpensPerMinute(config.authRateLimitScale ?? 1),
      ...opts.ticketing,
    },
  });
  ticketing.register(bind);

  // Notification feeds (ADR-0024): outbox hook + fan-out job on ticketing's queue and runner.
  const notifications = composeNotifications({
    mongo: opts.mongo,
    logger,
    queue: ticketing.queue,
    runner: ticketing.runner,
    clock: ticketing.clock,
    workspaces,
    systemEvents: events,
    ...(opts.notifications ? { limits: opts.notifications } : {}),
  });
  notifications.register(bind);

  // One job queue and one runner per process: KB ingestion shares ticketing's, so no runner
  // ever claims a job type it has no handler for. A test that injects its own KB queue gets a
  // KB-only runner (and turns the ticketing runner off).
  const kb = composeKb({
    mongo: opts.mongo,
    logger,
    audit,
    systemEvents: events,
    // The account charged for a workspace (its embedding slice), read in the job's own scope.
    ownerOf: async (ws) => (await workspaces.storageProfile(ws))?.ownerUserId ?? null,
    options: {
      ...opts.kb,
      queue: opts.kb?.queue ?? ticketing.queue,
      events: opts.kb?.events ?? ticketing.kbEvents,
      ...(opts.kb?.queue ? {} : { runner: opts.kb?.runner ?? ticketing.runner }),
    },
  });
  kb.register(bind);

  // The widget is composed after the AI module; the AI layer reads its origins lazily.
  const ai = composeAi({
    mongo: opts.mongo,
    db,
    logger,
    audit,
    workspaces,
    tickets: ticketing.tickets,
    queue: ticketing.queue,
    runner: ticketing.runner,
    runJobs: opts.ticketing?.runJobs !== false,
    jobsClock: ticketing.clock,
    kb: kbPortFromModule(kb),
    quotas: demoGate.gate.wrapAiQuotas(quotas),
    isDemoWorkspace: async (ws) => (await demoGate.gate.sessionOfWorkspace(ws)) !== null,
    // AI-first chat reads the widget's AI-answers settings lazily (composed below).
    chatConfig: () => {
      const w = widgetRef.current?.service;
      return w
        ? {
            config: (ws) => w.chatConfig(ws),
            reserveVerifiedTriage: (ws) => w.reserveVerifiedTriage(ws),
            refundVerifiedTriage: (ws) => w.refundVerifiedTriage(ws),
          }
        : null;
    },
    alert: opsAlert,
    // Default link allowlist for drafts: the hosts of the widget's allowed origins.
    workspaceDomains: async (ws) =>
      ((await widgetRef.current?.service.activeConfig(ws))?.allowedOrigins ?? []).flatMap((o) => {
        try {
          return [new URL(o).hostname.toLowerCase()];
        } catch {
          return [];
        }
      }),
    options: {
      ...opts.ai,
      providers: demoGate.gate.wrapProviders(
        opts.ai?.providers ?? providersFromConfig(aiConfig, opts.ai?.fetch),
        // RS-M6: while tenant AI is off, demo workspaces get recorded responses only.
        { live: aiConfig.tenantEnableAllowed ?? opts.ai?.production !== true },
      ),
      http: demoGate.gate.guardHttp(
        opts.ai?.http ?? new SafeHttpClient({ allowHttp: false, defaultTimeoutMs: 5_000 }),
      ),
    },
  });
  ai.register(bind);

  const integrations = composeIntegrations({
    mailThreading: ticketing.mailThreading,
    db,
    mongo: opts.mongo,
    logger,
    audit,
    workspaces,
    mailer,
    quotas,
    queue: ticketing.queue,
    runner: ticketing.runner,
    clock: ticketing.clock,
    appBaseUrl: config.appBaseUrl,
    accessTokenSecret: config.auth.accessTokenSecret,
    previousAccessTokenSecret: config.auth.accessTokenPreviousSecret,
    encryptionKeys: opts.ticketing?.encryptionKeys ?? [],
    production: config.env === 'production',
    runJobs: opts.ticketing?.runJobs !== false,
    options: {
      ...opts.integrations,
      http: demoGate.gate.guardHttp(
        opts.integrations?.http ??
          new SafeHttpClient({
            allowHttp: config.env !== 'production',
            defaultTimeoutMs: 10_000,
          }),
      ),
    },
  });
  integrations.register(bind);

  const widget = composeWidget({
    mongo: opts.mongo,
    logger,
    audit,
    workspaces,
    ticketing,
    kb,
    quotas,
    mailer,
    encryptionKeys: opts.ticketing?.encryptionKeys ?? [],
    tokenSecrets: [
      config.auth.accessTokenSecret,
      ...(config.auth.accessTokenPreviousSecret ? [config.auth.accessTokenPreviousSecret] : []),
    ],
    bound,
    ai: { settings: ai.settings, gateway: ai.gateway, chat: ai.chat },
    ...(opts.widget ? { options: opts.widget } : {}),
  });
  widgetRef.current = widget;
  widget.register(bind);

  const demo = composeDemo({
    ...demoGate,
    mongo: opts.mongo,
    db,
    clock: ticketing.clock,
    quotas,
    queue: ticketing.queue,
    runner: ticketing.runner,
    auth,
    workspaces,
    sla: ticketing.sla,
    aiSettings: ai.settings,
    widget: widget.service,
    analytics: integrations.analytics,
    tickets: ticketing.tickets,
    embeddings: kb.embeddings,
    events,
    audit,
    logger,
    appBaseUrl: config.appBaseUrl,
    originCheck: binderDeps.originCheck,
    runJobs: opts.ticketing?.runJobs !== false,
    ...(opts.demo ? { options: opts.demo } : {}),
  });
  demo.register(bind);

  const rawRoutes: RawRoute[] = [...ticketing.rawRoutes, ...widget.rawRoutes];
  if (config.env !== 'production') {
    // Development aid only: the committed apps/api/openapi.json is the published contract.
    const docs = Router();
    const document = buildOpenApiDocument(opts.version);
    docs.get(['/', '/openapi.json'], (_req, res) => {
      res.set('Cache-Control', 'no-store').json(document);
    });
    rawRoutes.push({ path: '/api/docs', router: docs });
  }

  return {
    rawRoutes,
    routes: [{ path: '/', router }],
    boundOperations: bound,
    services: { auth, workspaces, invites, apiKeys, audit },
    cache,
    events,
    background,
    kb,
    // Draining also ends the widget's visitor streams (main.ts drains through ticketing).
    ticketing: {
      ...ticketing,
      beginDrain: () => {
        ticketing.beginDrain();
        widget.beginDrain();
      },
    },
    ai,
    widget,
    integrations,
    demo,
    notifications,
    storage,
    edgeUsage,
    retention,
    init: async () => {
      // The timing dummy for unknown-account logins, before the first request (RH1). A failure
      // is not fatal: the first unknown-account login creates it instead.
      await passwords.warmUp().catch((err: unknown) => {
        logger.warn({ err }, 'password hasher warm-up failed; the dummy hash is created on demand');
      });
      await ticketing.ready();
      await kb.ready();
      await ai.repo.ensureIndexes();
      await storage?.quota.ensureIndexes();
      await widget.ready();
      await integrations.ready();
      await notifications.ready();
      await demo.ready();
    },
    start: () => {
      events.start();
      kb.start();
      ai.start();
      ticketing.start();
      widget.start();
      integrations.start();
      demo.start();
      storage?.start();
      edgeUsage?.start();
      retention?.start();
    },
    stop: async () => {
      storage?.stop();
      retention?.stop();
      await edgeUsage?.stop().catch(() => undefined);
      widget.stop();
      await ticketing.stop();
      await events.stop();
      await kb.stop();
      await background.drain();
      // Native argon2 work must finish before the environment goes away (Napi::Error abort).
      await passwords.drain();
    },
  };
}

export { API_PREFIX };
