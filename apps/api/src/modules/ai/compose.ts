import type { AiProvider } from '@resolve/shared';
import type { Kysely } from 'kysely';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import { DEFAULT_AI_CONFIG, type AiConfig } from '../../config/ai-config.js';
import type { Bind } from '../../http/contract-route.js';
import { systemClock, type Clock } from '../../infra/clock.js';
import { SafeHttpClient } from '../../infra/http/safe-http-client.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import { PermanentJobError } from '../../infra/jobs/queue.js';
import type { JobRunner } from '../../infra/jobs/runner.js';
import type { Database } from '../../infra/mysql/db.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { SecretBox, type EncryptionKey } from '../../infra/security/encryption.js';
import { currentScope, toWorkspaceId, type WorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditService } from '../audit/service.js';
import type { KbModule } from '../kb/compose.js';
import type { TicketsService } from '../tickets/service.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { ActionService } from './actions.js';
import {
  CHAT_VETTED_MODELS,
  unvettedChatPurposes,
  ChatAnswerService,
  type ChatConfigPort,
  type ChatVettedModels,
} from './chat.js';
import { DraftService, type KbPort } from './drafts.js';
import { AiGateway } from './gateway.js';
import {
  actionPayloadSchema,
  AI_ACTION_JOB,
  AI_CHAT_IDLE_JOB,
  AI_CHAT_JOB,
  AI_CHAT_WATCHDOG_JOB,
  AI_DRAFT_JOB,
  AI_TRIAGE_JOB,
  chatIdlePayloadSchema,
  chatPayloadSchema,
  draftPayloadSchema,
  triagePayloadSchema,
} from './jobs.js';
import { GeminiProvider, GroqProvider, WorkersAiProvider } from './providers/adapters.js';
import {
  AUTH_ALERT_WINDOW_MS,
  ProviderChain,
  type ChainAlert,
  type ChainOptions,
  type ProviderBudget,
} from './providers/chain.js';
import { ReplayProvider } from './providers/replay.js';
import { AI_CHAT_SWEEP_INTERVAL_MS, AI_CHAT_SWEEP_JOB, staleChatJob } from './sweep.js';
import { findStaleChats } from './system-repository.js';
import type { FetchLike, LlmProvider } from './providers/types.js';
import { AiRepository } from './repository.js';
import { registerAiRoutes } from './router.js';
import { AiService } from './service.js';
import { AiSettingsRepository, WIDGET_SLICE_SHARE } from './settings-repository.js';
import { AiSettingsService } from './settings.js';
import { TriageService } from './triage.js';

const DAY_MS = 86_400_000;

export interface AiComposeOptions {
  config?: AiConfig;
  /** Injected providers (tests, evals); default: adapters built from `config` credentials. */
  providers?: readonly LlmProvider[];
  /** fetch used by the default adapters (tests capture outbound payloads). */
  fetch?: FetchLike;
  /** Outbound client for tool endpoints (tests inject a resolver / local endpoint). */
  http?: SafeHttpClient;
  encryptionKeys?: readonly EncryptionKey[];
  clock?: Clock;
  /** Production refuses http tool endpoints. */
  production?: boolean;
  chain?: Partial<Pick<ChainOptions, 'maxRetryWaitMs' | 'breakerOpenMs' | 'sleep' | 'random'>>;
  /** Draft model ladder override (tests); default from config (GROQ_DRAFT_MODEL). */
  draftModels?: Partial<Record<AiProvider, readonly string[]>>;
  /**
   * Platform chat token share left today (ADR-0019 5.7); false makes AI chat hand over with
   * `ai_budget`. Default: the token budget from config (AI_DAILY_TOKEN_BUDGET_GROQ).
   */
  chatTokensAvailable?: () => Promise<boolean>;
  /** Retrieval floor for AI chat answers (tests); default CHAT_MIN_TOP_SIMILARITY. */
  chatMinTopSimilarity?: number;
  /**
   * Models an autonomous chat send may come from (default CHAT_VETTED_MODELS, the ones the chat
   * eval measures; tests with scripted providers pass their own). null accepts any model and is
   * the default only with AI_REPLAY_CASSETTES (test-only replay).
   */
  chatVettedModels?: ChatVettedModels | null;
}

export interface AiModule {
  service: AiService;
  settings: AiSettingsService;
  triage: TriageService;
  drafts: DraftService;
  actions: ActionService;
  chat: ChatAnswerService;
  gateway: AiGateway;
  chain: ProviderChain;
  repo: AiRepository;
  register(bind: Bind): void;
  start(): void;
}

/** Default adapters from configured credentials (a provider without a key is skipped). */
export function providersFromConfig(config: AiConfig, fetchImpl: FetchLike = fetch): LlmProvider[] {
  // Test-only replay (config refuses it outside NODE_ENV=test): recorded output, no network.
  if (config.replayDir) return [new ReplayProvider(config.replayDir)];
  const p = config.providers;
  return [
    ...(p.groq ? [new GroqProvider(p.groq.apiKey, p.groq.model, fetchImpl)] : []),
    ...(p.gemini ? [new GeminiProvider(p.gemini.apiKey, p.gemini.model, fetchImpl)] : []),
    ...(p.workersAi
      ? [
          new WorkersAiProvider(
            p.workersAi.accountId,
            p.workersAi.apiToken,
            p.workersAi.model,
            fetchImpl,
          ),
        ]
      : []),
  ];
}

/**
 * Platform-wide daily request budget per provider (durable, shared by every instance), then the
 * workspace's fair share of it, so a few busy tenants cannot drain the free tier for everyone
 * (review M1), plus a shared busy pool that keeps a reserve for quiet workspaces. A refusal
 * gives every unit it took back.
 *
 * Tokens (Groq free tier: ~200 000 a day per organisation, besides ~1 000 requests) get the same
 * structure, in weighted units: a call takes its estimate atomically from the platform total
 * (`ai:tokens:<provider>`, the key other features read for headroom), from the workspace's share
 * (`ai:tokens:<provider>:<ws>`, widget calls also within `:<ws>:widget`, half of it) and, once past
 * a light allowance, from the busy pool (`ai:tokens:<provider>:busy`, capped below the total), so
 * one busy tenant can never use the tokens quiet workspaces need (review H2). The returned grant
 * settles each counter to what the call really cost (see ProviderChain for failed calls).
 */
export function fairShareBudget(
  quotas: QuotaStore,
  config: Pick<AiConfig, 'dailyBudgets' | 'workspaceBudgetShare' | 'dailyTokenBudgets'>,
  now: () => number,
  alert?: ChainAlert,
): ProviderBudget {
  const tokenKey = (provider: AiProvider) => `ai:tokens:${provider}`;
  // Every refused call would otherwise log the same alert: once per provider per window.
  const exhaustedAt = new Map<AiProvider, number>();
  const warnIfCrossed = (provider: AiProvider, budget: number, before: number, after: number) => {
    // One warning when the day crosses 80 % (the alerter also limits mail to one per hour).
    const warnAt = Math.floor(budget * TOKEN_WARN_SHARE);
    if (after >= warnAt && before < warnAt) {
      alert?.(
        `ai:tokens:${provider}:warn`,
        `AI provider ${provider}: ${String(Math.round(TOKEN_WARN_SHARE * 100))} % of the daily token budget used`,
        { provider, usedTokens: after, budgetTokens: budget },
      );
    }
  };
  const reportExhausted = (provider: AiProvider, at: number, used: number, budget: number) => {
    const last = exhaustedAt.get(provider);
    if (last !== undefined && at - last < AUTH_ALERT_WINDOW_MS) return;
    exhaustedAt.set(provider, at);
    alert?.(
      `ai:tokens:${provider}:exhausted`,
      `AI provider ${provider}: daily token budget used up; its calls are skipped until 00:00 UTC`,
      { provider, usedTokens: used, budgetTokens: budget },
    );
  };

  return {
    reserve: async (provider, workspaceId, slice = 'main', estimatedTokens = 0) => {
      const at = now();
      // Everything taken so far, given back on a refusal AND when a counter call throws midway
      // (re-review 2: a Mongo blip must not leave units taken until midnight).
      const undo: (() => Promise<void>)[] = [];
      const rollback = async () => {
        for (const step of undo.splice(0).reverse()) {
          try {
            await step();
          } catch {
            // Best effort: the original refusal or error is what the caller needs.
          }
        }
      };
      const units = Math.max(0, Math.round(estimatedTokens));
      // Token counters this call took its estimate from (settled to the real cost later).
      const charged: string[] = [];
      const take = async (key: string, limit: number) => {
        if (!(await quotas.take(key, DAY_MS, units, limit, at))) return false;
        charged.push(key);
        undo.push(() => quotas.give(key, DAY_MS, units, at));
        return true;
      };
      const reserve = async (key: string, limit: number) => {
        if (!(await quotas.reserve(key, DAY_MS, limit, at))) return false;
        undo.push(() => quotas.refund(key, DAY_MS, at));
        return true;
      };
      try {
        // Requests: platform, the workspace's share, then the busy pool.
        const total = config.dailyBudgets[provider];
        if (!(await reserve(`ai:provider:${provider}`, total))) return false;
        if (workspaceId) {
          const share = Math.max(1, Math.floor(total * config.workspaceBudgetShare));
          // Widget traffic has its own key and a smaller share, so it cannot drain the workspace's.
          const key =
            slice === 'widget'
              ? `ai:provider:${provider}:${workspaceId}:widget`
              : `ai:provider:${provider}:${workspaceId}`;
          const limit =
            slice === 'widget' ? Math.max(1, Math.floor(share * WIDGET_SLICE_SHARE)) : share;
          const used = await quotas.peek(key, DAY_MS, at);
          if (!(await reserve(key, limit))) {
            await rollback();
            return false;
          }
          // Beyond a light allowance, units also come from a shared "busy" pool capped below the
          // total, so a reserve stays for quiet workspaces however many tenants are busy (final
          // check M1: four workspaces at the 25 % share could otherwise drain a provider).
          if (used >= Math.max(1, Math.floor(total * LIGHT_SHARE))) {
            const busyCap = Math.max(1, Math.floor(total * (1 - RESERVE_SHARE)));
            if (!(await reserve(`ai:provider:${provider}:busy`, busyCap))) {
              await rollback();
              return false;
            }
          }
        }

        const tokenBudget = config.dailyTokenBudgets?.[provider];
        if (tokenBudget === undefined) return true;
        const before = await quotas.peek(tokenKey(provider), DAY_MS, at);
        if (!(await take(tokenKey(provider), tokenBudget))) {
          reportExhausted(provider, at, before, tokenBudget);
          await rollback();
          return false;
        }
        warnIfCrossed(provider, tokenBudget, before, before + units);
        if (workspaceId) {
          // The workspace's share covers all its traffic; widget calls also stay within a
          // sub-limit of it (half: about ten AI chat answers a day on the free Groq budget, while
          // the rest of the share stays for agents' drafts).
          const share = Math.max(1, Math.floor(tokenBudget * config.workspaceBudgetShare));
          const key = `ai:tokens:${provider}:${workspaceId}`;
          const used = await quotas.peek(key, DAY_MS, at);
          if (!(await take(key, share))) {
            await rollback();
            return false;
          }
          if (slice === 'widget') {
            const widgetLimit = Math.max(1, Math.floor(share * WIDGET_TOKEN_SLICE_SHARE));
            if (!(await take(`${key}:widget`, widgetLimit))) {
              await rollback();
              return false;
            }
          }
          if (used >= Math.max(1, Math.floor(tokenBudget * LIGHT_SHARE))) {
            const busyCap = Math.max(1, Math.floor(tokenBudget * (1 - RESERVE_SHARE)));
            if (!(await take(`ai:tokens:${provider}:busy`, busyCap))) {
              await rollback();
              return false;
            }
          }
        }
        let settled = false;
        return {
          settle: async (tokens: number) => {
            if (settled) return;
            settled = true;
            const delta = Math.max(0, Math.round(tokens)) - units;
            if (delta === 0) return;
            const moved: string[] = [];
            try {
              for (const key of charged) {
                if (delta > 0) {
                  const after = await quotas.add(key, DAY_MS, delta, at);
                  if (key === tokenKey(provider)) {
                    warnIfCrossed(provider, tokenBudget, after - delta, after);
                  }
                } else {
                  await quotas.give(key, DAY_MS, -delta, at);
                }
                moved.push(key);
              }
            } catch (err) {
              // Every counter keeps the same charge (re-review 3): a write that fails midway
              // moves the counters already settled back to the estimate.
              for (const key of moved) {
                await (
                  delta > 0
                    ? quotas.give(key, DAY_MS, delta, at)
                    : quotas.add(key, DAY_MS, -delta, at)
                ).catch(() => undefined);
              }
              throw err;
            }
          },
        };
      } catch (err) {
        await rollback();
        throw err;
      }
    },
  };
}

/**
 * Widget calls' token sub-limit, as a share of the workspace's token share (re-review 2: 0.2 left
 * 9 000 Groq tokens, two or three AI chat answers a day). 180 000 x 0.25 x 0.5 = 22 500 tokens,
 * about 13 answers at the ~1 700 tokens one answer and its verification cost in the chat evals.
 */
export const WIDGET_TOKEN_SLICE_SHARE = 0.5;

/**
 * AI-first widget chat's share of the platform Groq token budget (ADR-0019 5.7): chat may call the
 * model only while the day's Groq tokens (T1b's `ai:tokens:groq` counter, every purpose) are below
 * `budget * AI_CHAT_TOKEN_SHARE`. Soft by one call, accepted. Without a token budget: always true.
 */
export function chatTokenHeadroom(
  quotas: QuotaStore,
  config: Pick<AiConfig, 'dailyTokenBudgets' | 'chatTokenShare'>,
  now: () => number,
): () => Promise<boolean> {
  return async () => {
    const budget = config.dailyTokenBudgets?.groq;
    if (budget === undefined) return true;
    const used = await quotas.peek('ai:tokens:groq', DAY_MS, now());
    return used < Math.floor(budget * (config.chatTokenShare ?? 0.5));
  };
}

/** Share of a daily token budget at which operators are warned. */
export const TOKEN_WARN_SHARE = 0.8;

/** Units a workspace takes before counting as busy, and the share kept back for quiet ones. */
export const LIGHT_SHARE = 0.02;
export const RESERVE_SHARE = 0.2;

/** Adapts the Phase 4 module: public passages only (drafts go to customers), with full text. */
export function kbPortFromModule(kb: Pick<KbModule, 'search' | 'repo'>): KbPort {
  return {
    retrieveForTicket: (ws, ticket) =>
      kb.search.retrieveForTicket(ws, ticket, { audience: 'customer', k: 6 }),
    passages: async (ws, ids) =>
      new Map(
        (await kb.repo.getChunks(ws, [...ids])).map((c) => [
          String(c._id),
          { text: c.text, suspicious: c.suspicious === true },
        ]),
      ),
    document: async (ws, documentId) => {
      const d = await kb.repo.findDocument(ws, documentId);
      return d ? { version: d.version, title: d.title, uploaded: d.file !== null } : null;
    },
  };
}

/** Builds the Phase 5 AI module on the shared queue/runner, tickets and knowledge base. */
/**
 * Boot check (re-review L-4): the AI chat purposes no configured Groq model is vetted for. Chat
 * runs the draft ladder then GROQ_MODEL; verify runs GROQ_MODEL. Empty without Groq or without a
 * vetted list (replay).
 */
export function unvettedChatModels(
  config: Pick<AiConfig, 'providers' | 'draftModels'>,
  draftModels: Partial<Record<AiProvider, readonly string[]>> | undefined,
  vetted: ChatVettedModels | null,
): ('chat' | 'verify')[] {
  const groq = config.providers.groq;
  if (!vetted || !groq) return [];
  const ladder = [...((draftModels ?? config.draftModels).groq ?? []), groq.model];
  return unvettedChatPurposes(
    { chat: ladder.map((m) => `groq:${m}`), verify: [`groq:${groq.model}`] },
    vetted,
  );
}

export function composeAi(deps: {
  mongo: Connection;
  db: Kysely<Database>;
  logger: Logger;
  audit: AuditService;
  workspaces: WorkspacesService;
  tickets: TicketsService;
  queue: JobQueue;
  runner: JobRunner;
  /** False for ROLE=http: no recurring sweep is scheduled from this process. */
  runJobs?: boolean;
  /** The job queue's clock: the recurring sweep schedules and ages chats on the queue's time. */
  jobsClock?: Clock;
  kb: KbPort;
  quotas: QuotaStore;
  /** The workspace's own domains from its settings (default link allowlist for drafts). */
  workspaceDomains?: (ws: WorkspaceId) => Promise<string[]>;
  /**
   * Live-demo workspaces (sandboxed, ADR-0010 notes): they keep the AI pipeline while the operator
   * switch is off, and the demo provider wrapper serves them recorded responses instead.
   */
  isDemoWorkspace?: (ws: WorkspaceId) => Promise<boolean>;
  /** The widget's AI-answers settings, read lazily (the widget is composed after AI). */
  chatConfig?: () => ChatConfigPort | null;
  /** Operator alerts (bad provider key, token budget): logged, mailed to ALERT_EMAIL hourly. */
  alert?: ChainAlert;
  options?: AiComposeOptions;
}): AiModule {
  const opts = deps.options ?? {};
  const config = opts.config ?? DEFAULT_AI_CONFIG;
  const logger = deps.logger.child({ module: 'ai' });
  const chatVetted =
    opts.chatVettedModels !== undefined
      ? opts.chatVettedModels
      : config.replayDir
        ? null
        : CHAT_VETTED_MODELS;
  // An operator who changes GROQ_MODEL / GROQ_DRAFT_MODEL away from the vetted models silently
  // turns AI chat into "always hand over": say so at boot (DEPLOY.md, AI chat models).
  const missing = unvettedChatModels(config, opts.draftModels, chatVetted);
  if (missing.length > 0) {
    logger.warn(
      { purposes: missing, vetted: chatVetted },
      'AI chat: no vetted model configured; every widget AI chat will hand over',
    );
  }
  const clock = opts.clock ?? systemClock;
  const repo = new AiRepository(deps.mongo);
  const settingsRepo = new AiSettingsRepository(deps.db);
  // RS-M6 / ADR-0010: the Gemini free tier may use prompts, so production runs Gemini only on a
  // paid project. The env parser already refuses to boot otherwise; this guards programmatic
  // configs too, and workspaces cannot opt into Gemini unless it is permitted here.
  const geminiConfigured =
    config.providers.gemini !== null || (opts.providers ?? []).some((p) => p.id === 'gemini');
  if (
    opts.production === true &&
    config.providers.gemini !== null &&
    config.geminiPaidTier !== true
  ) {
    throw new Error(
      'Gemini is configured in production without AI_GEMINI_PAID_TIER=true (ADR-0010)',
    );
  }
  const geminiPermitted =
    geminiConfigured && (opts.production !== true || config.geminiPaidTier === true);
  // RS-M6: the operator switch for tenant AI (AI_TENANT_ENABLE_ALLOWED). A programmatic config
  // without it is treated as off in production.
  const tenantAiAllowed = config.tenantEnableAllowed ?? opts.production !== true;
  const operatorAllows = async (ws: WorkspaceId): Promise<boolean> =>
    tenantAiAllowed || (await deps.isDemoWorkspace?.(ws)) === true;
  const chain = new ProviderChain({
    providers: opts.providers ?? providersFromConfig(config, opts.fetch),
    providerTimeoutMs: config.providerTimeoutMs,
    budget: fairShareBudget(deps.quotas, config, () => clock.now().getTime(), deps.alert),
    ...(deps.alert ? { alert: deps.alert } : {}),
    logger,
    ...opts.chain,
  });
  // https only, to ports 443/8443, in every environment; tests inject their own client (L3).
  const http = opts.http ?? new SafeHttpClient({ allowHttp: false, defaultTimeoutMs: 5_000 });
  const settings = new AiSettingsService({
    repo: settingsRepo,
    calls: repo,
    audit: deps.audit,
    secrets: new SecretBox(opts.encryptionKeys ?? []),
    http,
    clock,
    logger,
    configuredProviders: () => chain.configured,
    production: opts.production === true,
    geminiPermitted: () => geminiPermitted,
    operatorAllows,
    kb: deps.kb,
    ...(deps.workspaceDomains ? { workspaceDomains: deps.workspaceDomains } : {}),
  });
  const gateway = new AiGateway({
    chain,
    repo,
    settings: settingsRepo,
    clock,
    logger,
    // Chat answers use the drafts ladder (GROQ_DRAFT_MODEL first, then GROQ_MODEL).
    purposeModels: {
      draft: opts.draftModels ?? config.draftModels,
      chat: opts.draftModels ?? config.draftModels,
    },
    operatorAllows,
  });
  const triage = new TriageService({
    gateway,
    repo,
    settings,
    tickets: deps.tickets,
    queue: deps.queue,
    audit: deps.audit,
    clock,
    logger,
  });
  const drafts = new DraftService({
    connection: deps.mongo,
    queue: deps.queue,
    gateway,
    repo,
    settings,
    tickets: deps.tickets,
    kb: deps.kb,
    audit: deps.audit,
    clock,
    logger,
  });
  const actions = new ActionService({
    connection: deps.mongo,
    queue: deps.queue,
    repo,
    settings,
    tickets: deps.tickets,
    workspaces: deps.workspaces,
    http,
    audit: deps.audit,
    clock,
    logger,
  });
  const chat = new ChatAnswerService({
    gateway,
    repo,
    settings,
    tickets: deps.tickets,
    kb: deps.kb,
    clock,
    logger,
    config: () => deps.chatConfig?.() ?? null,
    chatTokensAvailable:
      opts.chatTokensAvailable ??
      chatTokenHeadroom(deps.quotas, config, () => clock.now().getTime()),
    ...(opts.chatMinTopSimilarity !== undefined
      ? { minTopSimilarity: opts.chatMinTopSimilarity }
      : {}),
    vettedModels: chatVetted,
  });
  const service = new AiService({
    settings,
    triage,
    drafts,
    actions,
    gateway,
    repo,
    tickets: deps.tickets,
    queue: deps.queue,
  });

  // Job handlers run in the job's tenant scope (runner.ts).
  const scopeWorkspace = () => {
    const scope = currentScope();
    if (scope?.kind !== 'tenant') throw new PermanentJobError('AI job without a workspace');
    return toWorkspaceId(scope.workspaceId);
  };
  const ready = () => repo.ensureIndexes();
  deps.runner.register(AI_TRIAGE_JOB, async (job) => {
    const p = triagePayloadSchema.safeParse(job.payload);
    if (!p.success) throw new PermanentJobError('invalid ai.triage payload');
    await ready();
    await triage.run(scopeWorkspace(), p.data, currentRequestId());
  });
  deps.runner.register(AI_DRAFT_JOB, async (job) => {
    const p = draftPayloadSchema.safeParse(job.payload);
    if (!p.success) throw new PermanentJobError('invalid ai.draft payload');
    await ready();
    await drafts.generate(scopeWorkspace(), p.data, currentRequestId());
  });
  deps.runner.register(AI_CHAT_JOB, async (job) => {
    const p = chatPayloadSchema.safeParse(job.payload);
    if (!p.success) throw new PermanentJobError('invalid ai.chat.answer payload');
    await ready();
    await chat.handle(scopeWorkspace(), p.data, currentRequestId());
  });
  deps.runner.register(AI_CHAT_WATCHDOG_JOB, async (job) => {
    const p = chatPayloadSchema.safeParse(job.payload);
    if (!p.success) throw new PermanentJobError('invalid ai.chat.watchdog payload');
    await ready();
    await chat.watchdog(scopeWorkspace(), p.data);
  });
  deps.runner.register(AI_CHAT_IDLE_JOB, async (job) => {
    const p = chatIdlePayloadSchema.safeParse(job.payload);
    if (!p.success) throw new PermanentJobError('invalid ai.chat.idle payload');
    await ready();
    await chat.idle(scopeWorkspace(), p.data);
  });
  // Backstop sweep (ai/sweep.ts): a recurring system job, one per slot cluster-wide; the next
  // slot is queued before sweeping, so a failing sweep never stops the schedule.
  const sweepSlot = (at: number) => Math.floor(at / AI_CHAT_SWEEP_INTERVAL_MS);
  const sweepJob = (at: number) => ({
    type: AI_CHAT_SWEEP_JOB,
    workspaceId: null,
    payload: { slot: sweepSlot(at) },
    runAt: new Date(sweepSlot(at) * AI_CHAT_SWEEP_INTERVAL_MS),
    priorityClass: 'bulk' as const,
    maxAttempts: 3,
    idempotencyKey: `${AI_CHAT_SWEEP_JOB}:${String(sweepSlot(at))}`,
  });
  const jobsClock = deps.jobsClock ?? clock;
  deps.runner.register(AI_CHAT_SWEEP_JOB, async () => {
    const now = jobsClock.now();
    await deps.queue.enqueueSystem(
      sweepJob((sweepSlot(now.getTime()) + 1) * AI_CHAT_SWEEP_INTERVAL_MS),
    );
    const stale = await findStaleChats(deps.mongo, now);
    for (const s of stale) await deps.queue.enqueue(staleChatJob(s, sweepSlot(now.getTime())));
    if (stale.length > 0) logger.info({ stale: stale.length }, 'ai chat sweep');
  });
  deps.runner.register(AI_ACTION_JOB, async (job) => {
    const p = actionPayloadSchema.safeParse(job.payload);
    if (!p.success) throw new PermanentJobError('invalid ai.action.execute payload');
    await ready();
    await actions.execute(scopeWorkspace(), p.data.actionId, currentRequestId());
  });

  return {
    service,
    settings,
    triage,
    drafts,
    actions,
    chat,
    gateway,
    chain,
    repo,
    register: (bind) => {
      registerAiRoutes(bind, { ai: service, settings, triage, drafts, actions });
    },
    start: () => {
      ready().catch((err: unknown) => {
        logger.error({ err }, 'ai collections/indexes could not be ensured');
      });
      if (deps.runJobs === false) return;
      deps.queue.enqueueSystem(sweepJob(jobsClock.now().getTime())).catch((err: unknown) => {
        logger.warn({ err }, 'could not schedule the AI chat sweep');
      });
    },
  };
}

function currentRequestId(): string | null {
  const scope = currentScope();
  return scope?.kind === 'tenant' ? (scope.requestId ?? null) : null;
}
