import { CONTRACTS, type AiProvider, type ApiContract, type ContractName } from '@resolve/shared';
import type { Request, RequestHandler, Response } from 'express';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { requestMeta } from '../../http/middleware/auth.js';
import type { Clock } from '../../infra/clock.js';
import type { SafeHttpClient } from '../../infra/http/safe-http-client.js';
import type { Mailer, MailMessage } from '../../infra/mail/mailer.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { currentScope } from '../../infra/tenancy/context.js';
import { TtlCache } from '../../infra/ttl-cache.js';
import { estimateTokens } from '../ai/providers/chain.js';
import {
  ProviderError,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
} from '../ai/providers/types.js';
import type { AuditService } from '../audit/service.js';
import type { Principal, TenantContext } from '../context.js';
import { isDemoAddress, type DemoLimits } from './config.js';
import { recordedResponse } from './recorded.js';
import type { DemoSessionDoc, DemoSystemRepository } from './system-repository.js';

/*
 * The demo gate: every control that keeps a demo workspace harmless, wired around the existing
 * modules at the composition root instead of inside them.
 *
 * - Requests: a guard the contract binder runs on every authenticated route, after the
 *   principal and the workspace are resolved, with the route's operationId (release security
 *   RS-H1: the decision is bound to the matched route and the authenticated principal, never to
 *   a re-parsed path, so case, encoding or slashes cannot route around it). A demo principal is
 *   a demo account (reserved `.invalid` address, checked on the account itself) or any principal
 *   inside a demo workspace. It may use ONLY the operations in DEMO_ALLOWED (deny by default:
 *   a new route is refused to demos until someone lists it), never with an API key, only in its
 *   own live workspace (404 after expiry), within its write, KB-write and body-size budgets.
 * - Mail: the outermost mail transport. Mail sent for a demo workspace, inside a demo scope or by
 *   a demo account is never handed to SMTP; it is recorded and marked on the ticket instead.
 *   Mail to a demo account address is dropped.
 * - Outbound HTTP (webhooks, agent tools): refused inside a demo workspace's scope.
 * - AI: provider calls in a demo scope spend the demo's live budget (per demo and per day, the
 *   demo token pool, plus the platform's provider request budget), never a tenant's share or the
 *   token counters tenants are checked against; past it, a labelled recorded response is served
 *   without any network call or budget.
 */

/**
 * The only operations a demo principal may use: the product tour (tickets, AI review, KB,
 * analytics, SLA, widget look) and reads. Everything else, including every route added later,
 * answers 403 DEMO_RESTRICTED: creating workspaces, invites, API keys, channels, webhooks,
 * tool endpoints, AI provider settings, uploads, rebuilds, password or role changes.
 */
export const DEMO_ALLOWED: ReadonlySet<ContractName> = new Set<ContractName>([
  // account
  'me',
  'logoutAll',
  'listSessions',
  'revokeSession',
  'getDemoSession',
  // workspace (reads)
  'listWorkspaces',
  'getWorkspace',
  'switchWorkspace',
  'listMembers',
  'listInvites',
  'listApiKeys',
  'listAuditLogs',
  // tickets, SLA, realtime
  'listTickets',
  'createTicket',
  'getTicket',
  'updateTicket',
  'replyToTicket',
  'addTicketNote',
  'assignTicket',
  'mergeTickets',
  'bulkUpdateTickets',
  'listTicketMessages',
  'getTicketMessage',
  'downloadAttachment',
  'countTickets',
  'listSavedViews',
  'createSavedView',
  'updateSavedView',
  'deleteSavedView',
  'retryMessageDelivery',
  'sendTicketTyping',
  'streamEvents',
  // notification centre (the visitor's own feed; ADR-0024)
  'listNotifications',
  'markNotificationRead',
  'markAllNotificationsRead',
  'markTicketNotificationsRead',
  'listSlaPolicies',
  'upsertSlaPolicy',
  'deleteSlaPolicy',
  'listChannels',
  'listInboundQuarantine',
  // AI review
  'getTicketAi',
  'takeOverAiChat',
  'runTicketTriage',
  'overrideTicketTriage',
  'generateDraft',
  'approveDraft',
  'rejectDraft',
  'approveAction',
  'rejectAction',
  'getAiSettings',
  'listAiTools',
  'listAiCalls',
  'listAiVerifiedDocuments',
  'verifyAiDocument',
  'unverifyAiDocument',
  // knowledge base (no uploads, no full re-index)
  'listKbCollections',
  'createKbCollection',
  'updateKbCollection',
  'deleteKbCollection',
  'listKbDocuments',
  'createKbArticle',
  'previewKbMarkdown',
  'getKbDocument',
  'updateKbDocument',
  'deleteKbDocument',
  'publishKbDocument',
  'unpublishKbDocument',
  'listKbDocumentVersions',
  'getKbDocumentVersion',
  'listKbDocumentChunks',
  'reindexKbDocument',
  'getKbStatus',
  'searchKb',
  'debugKbSearch',
  // widget (look and feel only: origins and identity are refused below) and integrations reads
  'getWidgetSettings',
  'updateWidgetSettings',
  'listWebhookEndpoints',
  'listWebhookDeliveries',
  'getWebhookDelivery',
  'getAnalyticsSettings',
  'listAnalyticsDays',
  'getAnalyticsSummary',
  'exportAnalyticsDays',
  'exportCsatResponses',
]);

/** Writes that re-embed KB content (Workers AI quota): their own, smaller budget. */
const KB_WRITES: ReadonlySet<ContractName> = new Set<ContractName>([
  'createKbArticle',
  'updateKbDocument',
  'publishKbDocument',
  'reindexKbDocument',
]);

/**
 * Frequent, storage-free writes that do not count against the demo's write budget. Marking
 * notifications read only sets `readAt` on the visitor's own existing items (opening a ticket
 * does it), so it must not use up the changes a visitor has for trying the product.
 */
const WRITE_EXEMPT: ReadonlySet<ContractName> = new Set<ContractName>([
  'sendTicketTyping',
  'switchWorkspace',
  'markNotificationRead',
  'markAllNotificationsRead',
  'markTicketNotificationsRead',
]);

/**
 * Widget fields that would put a demo's widget on other sites, or let AI answer visitors
 * without review (ADR-0019: AI answers are refused in demos; the seed shows them instead).
 */
const WIDGET_LOCKED_FIELDS = ['allowedOrigins', 'identityMode', 'aiAnswers'] as const;

/** Contract key by operationId (the binder passes contracts). */
const NAME_OF: ReadonlyMap<string, ContractName> = new Map(
  (Object.keys(CONTRACTS) as ContractName[]).map((name) => [CONTRACTS[name].operationId, name]),
);

const WRITE_METHODS = new Set(['post', 'put', 'patch', 'delete']);
const DAY_MS = 86_400_000;

export interface DemoGateDeps {
  repo: DemoSystemRepository;
  limits: DemoLimits;
  quotas: QuotaStore;
  clock: Clock;
  audit: AuditService;
  logger: Logger;
  /** Platform daily request budget per provider (AI config): live demo calls count against it. */
  providerBudgets: Readonly<Record<AiProvider, number>>;
  /**
   * Platform daily token budget per provider (AI config): live demo calls draw on their own pool,
   * `limits.aiTokenShare` of it, and never on the counter tenants are checked against.
   */
  providerTokenBudgets: Readonly<Partial<Record<AiProvider, number>>>;
}

/** Tokens one live demo call holds in the demo pool, settled once the call ran. */
interface LiveGrant {
  settle(tokens: number): Promise<void>;
  /** What the call reserved (its estimate). */
  estimate: number;
}

/** The account behind a user id (set once the auth service exists). */
export type AccountLookup = (userId: string) => Promise<{ email: string } | undefined>;

/** Called for every mail a demo workspace would have sent (set by the demo service). */
export type SimulatedMailHandler = (session: DemoSessionDoc, message: MailMessage) => Promise<void>;

const restricted = () =>
  AppError.withReason(
    403,
    'FORBIDDEN',
    'DEMO_RESTRICTED',
    'This is not available in the live demo; create your own workspace to use it',
  );

export class DemoGate {
  private readonly byWorkspace: TtlCache<DemoSessionDoc | null>;
  private readonly byUser: TtlCache<DemoSessionDoc | null>;
  private readonly accounts: TtlCache<boolean>;
  private simulated: SimulatedMailHandler | null = null;
  private accountLookup: AccountLookup | null = null;

  constructor(private readonly deps: DemoGateDeps) {
    // Short TTLs: budgets are enforced atomically in Mongo, the cache only spares the lookup.
    this.byWorkspace = new TtlCache(10_000, 5_000);
    this.byUser = new TtlCache(10_000, 5_000);
    this.accounts = new TtlCache(30_000, 10_000);
  }

  useAccountLookup(lookup: AccountLookup): void {
    this.accountLookup = lookup;
  }

  /**
   * Whether a user is a demo account, from the account itself (its reserved address), so it
   * holds even if the registry entry is gone. Unknown accounts are not demo accounts.
   */
  async isDemoAccount(userId: string): Promise<boolean> {
    const hit = this.accounts.get(userId);
    if (hit !== undefined) return hit;
    if (!this.accountLookup) throw new Error('demo gate: account lookup not wired');
    const account = await this.accountLookup(userId);
    const demo = account !== undefined && isDemoAddress(account.email);
    this.accounts.set(userId, demo);
    return demo;
  }

  get limits(): DemoLimits {
    return this.deps.limits;
  }

  onSimulatedMail(handler: SimulatedMailHandler): void {
    this.simulated = handler;
  }

  /** The demo session owning `workspaceId`, or null for every real workspace (cached). */
  async sessionOfWorkspace(workspaceId: string): Promise<DemoSessionDoc | null> {
    const hit = this.byWorkspace.get(workspaceId);
    if (hit !== undefined) return hit;
    const session = await this.deps.repo.byWorkspace(workspaceId);
    this.byWorkspace.set(workspaceId, session);
    return session;
  }

  async sessionOfUser(userId: string): Promise<DemoSessionDoc | null> {
    const hit = this.byUser.get(userId);
    if (hit !== undefined) return hit;
    const session = await this.deps.repo.byUser(userId);
    this.byUser.set(userId, session);
    return session;
  }

  /** Drops cached lookups (a demo was created, activated or purged on this instance). */
  forget(session: Pick<DemoSessionDoc, 'demoWorkspaceId' | 'userIds'>): void {
    if (session.demoWorkspaceId) this.byWorkspace.delete(session.demoWorkspaceId);
    for (const u of session.userIds) {
      this.byUser.delete(u);
      this.accounts.delete(u);
    }
  }

  private live(session: DemoSessionDoc): boolean {
    return (
      session.status === 'active' && session.expiresAt.getTime() > this.deps.clock.now().getTime()
    );
  }

  private async demoInScope(): Promise<DemoSessionDoc | null> {
    const scope = currentScope();
    if (scope?.kind !== 'tenant') return null;
    return this.sessionOfWorkspace(scope.workspaceId);
  }

  // ---------------------------------------------------------------- requests

  /**
   * The demo guard of one route, for the contract binder: runs after authentication (and, on
   * workspace routes, after resolveTenant and authorize). Routes without a principal (public,
   * cookie, widget) get none.
   */
  contractGuard(contract: ApiContract): RequestHandler | undefined {
    if (contract.auth !== 'bearer' && contract.auth !== 'bearerOrApiKey') return undefined;
    const name = NAME_OF.get(contract.operationId);
    if (!name) throw new Error(`demo gate: unknown contract ${contract.operationId}`);
    return (req, res, next) => {
      this.check(name, contract, req, res).then(
        () => {
          next();
        },
        (err: unknown) => {
          next(err);
        },
      );
    };
  }

  private async check(
    name: ContractName,
    contract: ApiContract,
    req: Request,
    res: Response,
  ): Promise<void> {
    const locals = res.locals as { principal?: Principal; tenant?: TenantContext };
    const principal = locals.principal;
    if (!principal) return;
    const tenant = locals.tenant;
    const demoAccount =
      principal.kind === 'user' ? await this.isDemoAccount(principal.userId) : false;
    const scoped = tenant ? await this.sessionOfWorkspace(tenant.workspaceId) : null;
    const keyed =
      principal.kind === 'apiKey' ? await this.sessionOfWorkspace(principal.workspaceId) : null;
    if (!demoAccount && !scoped && !keyed) return; // a real account in a real workspace

    // API keys never act in a demo (none can be created; refuse any that exist anyway).
    if (principal.kind === 'apiKey') throw restricted();
    const session = (await this.sessionOfUser(principal.userId)) ?? scoped;
    const userId = principal.userId;
    // A demo account without a live demo has nothing left to reach.
    if (!session || !this.live(session) || !session.userIds.includes(userId)) {
      throw AppError.notFound();
    }
    if (tenant && tenant.workspaceId !== session.demoWorkspaceId) throw AppError.notFound();
    if (!DEMO_ALLOWED.has(name)) {
      await this.blocked(session, userId, name, req);
      throw restricted();
    }
    if (name === 'updateWidgetSettings' && req.body && typeof req.body === 'object') {
      const body = req.body as Record<string, unknown>;
      if (WIDGET_LOCKED_FIELDS.some((f) => f in body)) {
        await this.blocked(session, userId, name, req);
        throw restricted();
      }
    }
    if (!WRITE_METHODS.has(contract.method) || WRITE_EXEMPT.has(name)) return;
    const bytes = Buffer.byteLength(JSON.stringify(req.body ?? {}));
    if (bytes > this.deps.limits.maxBodyBytes) {
      throw new AppError(
        413,
        'PAYLOAD_TOO_LARGE',
        `The live demo accepts at most ${String(Math.floor(this.deps.limits.maxBodyBytes / 1024))} KB per change`,
      );
    }
    if (!(await this.deps.repo.take(session._id, 'writes', this.deps.limits.writesPerDemo))) {
      throw new AppError(
        429,
        'RATE_LIMITED',
        'This demo reached its change limit; start a new demo or create your own workspace',
      );
    }
    if (KB_WRITES.has(name)) {
      if (!(await this.deps.repo.take(session._id, 'kbWrites', this.deps.limits.kbWritesPerDemo))) {
        await this.deps.repo.give(session._id, 'writes');
        throw new AppError(
          429,
          'RATE_LIMITED',
          'This demo reached its knowledge base change limit; existing articles stay searchable',
        );
      }
    }
  }

  /**
   * Audits a refused operation once per demo session and operation (D-2): retries of the same
   * refused route only answer 403, so a loop cannot fill the shared audit log.
   */
  private async blocked(
    session: DemoSessionDoc,
    userId: string,
    op: ContractName,
    req: Request,
  ): Promise<void> {
    try {
      if (!(await this.deps.repo.firstRefusal(session._id, op))) return;
      await this.deps.audit.record({
        action: 'demo.action_blocked',
        workspaceId: session.demoWorkspaceId,
        actor: { type: 'user', id: userId },
        target: { type: 'operation', id: op },
        meta: { sessionId: session._id },
        request: requestMeta(req),
      });
    } catch (err) {
      this.deps.logger.warn({ err }, 'demo: blocked action not audited');
    }
  }

  // ---------------------------------------------------------------- mail

  /**
   * The outermost mail transport. Demo workspaces never reach SMTP (or the platform's mail
   * budget): their mail is handed to the simulation handler. A demo account address never
   * receives anything (it is on a reserved `.invalid` domain anyway).
   */
  wrapMailer(inner: Mailer): Mailer {
    return {
      send: async (message) => {
        if (isDemoAddress(message.to)) {
          this.deps.logger.info({ tag: message.tag }, 'demo: mail to a demo account dropped');
          return;
        }
        const scope = currentScope();
        const scopeWs = scope?.kind === 'tenant' ? scope.workspaceId : null;
        const scopeUser = scope?.kind === 'tenant' ? (scope.userId ?? null) : null;
        // Attributed to a demo by the message's workspace, the scope it is sent from (request
        // or job), or the account that triggered it: invites and notices carry no workspace id.
        const session =
          (message.workspaceId ? await this.sessionOfWorkspace(message.workspaceId) : null) ??
          (scopeWs ? await this.sessionOfWorkspace(scopeWs) : null);
        const byDemoAccount = (
          await Promise.all(
            [scopeUser, message.senderUserId ?? null, message.accountId ?? null]
              .filter((u): u is string => typeof u === 'string')
              .map((u) => this.isDemoAccount(u)),
          )
        ).some(Boolean);
        if (!session && !byDemoAccount) return inner.send(message);
        if (session && this.simulated) {
          await this.simulated(session, message);
          return;
        }
        this.deps.logger.warn({ tag: message.tag }, 'demo: mail from a demo account dropped');
      },
    };
  }

  // ---------------------------------------------------------------- outbound HTTP

  /** Refuses every outbound call made inside a demo workspace's scope (webhooks, tools). */
  guardHttp(inner: SafeHttpClient): SafeHttpClient {
    const refuse = async () => {
      if (await this.demoInScope()) {
        throw new Error('demo workspaces never call external URLs');
      }
    };
    return new Proxy(inner, {
      get: (target, prop, receiver) => {
        if (prop === 'request') {
          return async (...args: Parameters<SafeHttpClient['request']>) => {
            await refuse();
            return target.request(...args);
          };
        }
        if (prop === 'assertPublic') {
          return async (...args: Parameters<SafeHttpClient['assertPublic']>) => {
            await refuse();
            return target.assertPublic(...args);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
  }

  // ---------------------------------------------------------------- AI

  /**
   * Budget for the provider chain: inside a demo scope the platform's and the tenants' keys are
   * not touched here (the demo provider wrapper accounts for live calls itself, in the demo's own
   * counters), so a demo never uses a tenant's fair share, the shared busy pool or the platform
   * token total tenants are checked against, and a recorded response costs nothing (D-1).
   */
  wrapAiQuotas(inner: QuotaStore): QuotaStore {
    // Every request key (`ai:provider:...`) and every token key (`ai:tokens:...`: the platform
    // total, the per-workspace shares, the widget slices and the busy pool).
    const isDemoKey = async (key: string) =>
      (key.startsWith('ai:provider:') || key.startsWith('ai:tokens:')) &&
      (await this.demoInScope()) !== null;
    return {
      reserve: async (key, windowMs, limit, now) =>
        (await isDemoKey(key)) ? true : inner.reserve(key, windowMs, limit, now),
      refund: async (key, windowMs, now) => {
        if (!(await isDemoKey(key))) await inner.refund(key, windowMs, now);
      },
      hit: (key, windowMs, now) => inner.hit(key, windowMs, now),
      add: async (key, windowMs, n, now) =>
        (await isDemoKey(key)) ? 0 : inner.add(key, windowMs, n, now),
      take: async (key, windowMs, n, limit, now) =>
        (await isDemoKey(key)) ? true : inner.take(key, windowMs, n, limit, now),
      give: async (key, windowMs, n, now) => {
        if (!(await isDemoKey(key))) await inner.give(key, windowMs, n, now);
      },
      peek: (key, windowMs, now) => inner.peek(key, windowMs, now),
      mark: (key, ttlMs, now) => inner.mark(key, ttlMs, now),
      has: (key, now) => inner.has(key, now),
    };
  }

  /**
   * Wraps each provider: demo scopes spend the demo budget, then get recorded responses. With
   * `live: false` (the operator has not allowed tenant AI, RS-M6) a demo never reaches a provider:
   * visitor-typed text stays on the platform and every answer is a labelled recorded response.
   */
  wrapProviders(
    providers: readonly LlmProvider[],
    options: { live?: boolean } = {},
  ): LlmProvider[] {
    const live = options.live ?? true;
    return providers.map((p) => ({
      id: p.id,
      model: p.model,
      complete: async (req: LlmRequest, signal: AbortSignal): Promise<LlmResult> => {
        const session = await this.demoInScope();
        if (!session) return p.complete(req, signal);
        if (!live) return recordedResponse(req, p.id);
        const grant = await this.reserveLive(session, p.id, req);
        if (grant) {
          let res: LlmResult;
          try {
            res = await p.complete(req, signal);
          } catch (err) {
            await this.deps.repo.give(session._id, 'liveAiCalls');
            // Like the chain: a refused key or request costs nothing, any other failure (timeout,
            // 5xx, 429, dropped connection) may have been processed, so the prompt stays charged.
            const refused =
              err instanceof ProviderError &&
              (err.kind === 'auth_error' || err.kind === 'bad_request');
            await grant.settle(refused ? 0 : Math.max(0, grant.estimate - req.maxTokens));
            throw err;
          }
          // A response without usage keeps its estimate, never zero.
          const used = res.tokensIn + res.tokensOut;
          await grant.settle(used > 0 ? used : grant.estimate);
          return res;
        }
        if (await this.deps.repo.countRecorded(session._id, this.deps.clock.now())) {
          try {
            await this.deps.audit.record({
              action: 'demo.ai_budget_exhausted',
              workspaceId: session.demoWorkspaceId,
              actor: { type: 'system' },
              meta: { sessionId: session._id, liveCalls: session.liveAiCalls },
            });
          } catch (err) {
            this.deps.logger.warn({ err }, 'demo: AI budget exhaustion not audited');
          }
        }
        return recordedResponse(req, p.id);
      },
    }));
  }

  /**
   * One live call: the demo's own call budget, the daily demo call pool, the demo token pool
   * (the call's estimate, settled to its real cost) and the platform request budget. Null when
   * any of them refuses; nothing stays taken then.
   */
  private async reserveLive(
    session: DemoSessionDoc,
    provider: AiProvider,
    req: LlmRequest,
  ): Promise<LiveGrant | null> {
    const { quotas, limits } = this.deps;
    const now = this.deps.clock.now().getTime();
    if (!(await this.deps.repo.take(session._id, 'liveAiCalls', limits.aiCallsPerDemo))) {
      return null;
    }
    if (!(await quotas.reserve('demo:ai:day', DAY_MS, limits.aiCallsPerDay, now))) {
      await this.deps.repo.give(session._id, 'liveAiCalls');
      return null;
    }
    const estimate = estimateTokens(req);
    const tokenBudget = this.deps.providerTokenBudgets[provider];
    const poolKey = demoTokenKey(provider);
    const pooled = tokenBudget !== undefined;
    if (
      pooled &&
      !(await quotas.take(
        poolKey,
        DAY_MS,
        estimate,
        Math.floor(tokenBudget * limits.aiTokenShare),
        now,
      ))
    ) {
      await quotas.refund('demo:ai:day', DAY_MS, now);
      await this.deps.repo.give(session._id, 'liveAiCalls');
      return null;
    }
    const platform = `ai:provider:${provider}`;
    if (!(await quotas.reserve(platform, DAY_MS, this.deps.providerBudgets[provider], now))) {
      if (pooled) await quotas.give(poolKey, DAY_MS, estimate, now);
      await quotas.refund('demo:ai:day', DAY_MS, now);
      await this.deps.repo.give(session._id, 'liveAiCalls');
      return null;
    }
    let settled = false;
    return {
      estimate,
      settle: async (tokens: number) => {
        if (!pooled || settled) return;
        settled = true;
        const delta = Math.max(0, Math.round(tokens)) - estimate;
        try {
          if (delta > 0) await quotas.add(poolKey, DAY_MS, delta, now);
          else if (delta < 0) await quotas.give(poolKey, DAY_MS, -delta, now);
        } catch (err) {
          // A failed counter write only leaves the estimate charged for the day.
          this.deps.logger.warn({ err }, 'demo: AI token pool not settled');
        }
      },
    };
  }
}

/** The daily token pool all live demo calls share, per provider (not an `ai:` key: D-1). */
export const demoTokenKey = (provider: AiProvider): string => `demo:ai:tokens:${provider}`;
