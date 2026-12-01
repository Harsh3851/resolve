import { CONTRACTS, type AiProvider, type ContractName } from '@resolve/shared';
import type { Request, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { requestMeta } from '../../http/middleware/auth.js';
import type { Clock } from '../../infra/clock.js';
import type { SafeHttpClient } from '../../infra/http/safe-http-client.js';
import type { Mailer, MailMessage } from '../../infra/mail/mailer.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { currentScope } from '../../infra/tenancy/context.js';
import { TtlCache } from '../../infra/ttl-cache.js';
import type { LlmProvider, LlmRequest, LlmResult } from '../ai/providers/types.js';
import type { AuditService } from '../audit/service.js';
import type { AccessTokens } from '../auth/access-tokens.js';
import { isDemoAddress, type DemoLimits } from './config.js';
import { recordedResponse } from './recorded.js';
import type { DemoSessionDoc, DemoSystemRepository } from './system-repository.js';

/*
 * The demo gate: every control that keeps a demo workspace harmless, wired around the existing
 * modules at the composition root instead of inside them.
 *
 * - Requests: a router-level guard in front of every route. For the demo's own accounts it
 *   answers 404 once the demo expired, 403 DEMO_RESTRICTED for actions a demo may not take
 *   (invites, API keys, channels, webhooks, tool endpoints, AI provider settings, uploads...),
 *   and 429 when the demo's write or KB budget is used up. Everyone else passes untouched:
 *   anonymous callers still get 401 and non-members 404 from the normal guards.
 * - Mail: the outermost mail transport. Mail for a demo workspace is never handed to SMTP; it is
 *   recorded and marked on the ticket instead. Mail to a demo account address is dropped.
 * - Outbound HTTP (webhooks, agent tools): refused inside a demo workspace's scope.
 * - AI: provider calls in a demo scope spend the demo's live budget (per demo and per day, plus
 *   the platform's provider budget), never a tenant's share; past it, a labelled recorded
 *   response is served without any network call or budget.
 */

/** Operations a demo workspace's members may not use (on top of their role's permissions). */
const DENIED_IN_DEMO: ReadonlySet<ContractName> = new Set<ContractName>([
  'updateWorkspace',
  'deleteWorkspace',
  'transferOwnership',
  'leaveWorkspace',
  'updateMemberRole',
  'removeMember',
  'createInvite',
  'createApiKey',
  'createChannel',
  'rotateChannelSecrets',
  'deleteChannel',
  'releaseInboundQuarantine',
  'createWebhookEndpoint',
  'updateWebhookEndpoint',
  'rotateWebhookSecret',
  'testWebhookEndpoint',
  'redeliverWebhook',
  'updateAiSettings',
  'upsertOrderStatusTool',
  'rotateWidgetKey',
  'rotateWidgetIdentitySecret',
  'deleteWidgetIdentitySecret',
  'updateAnalyticsSettings',
  'rebuildAnalytics',
  'uploadKbDocument',
  'reindexKb',
]);

/** Account-level operations a demo account may not use (it must stay inside its demo). */
const DENIED_FOR_DEMO_ACCOUNTS: ReadonlySet<ContractName> = new Set<ContractName>([
  'createWorkspace',
  'acceptInvite',
  'changePassword',
  'resendVerification',
]);

/** Writes that re-embed KB content (Workers AI quota): their own, smaller budget. */
const KB_WRITES: ReadonlySet<ContractName> = new Set<ContractName>([
  'createKbArticle',
  'updateKbDocument',
  'publishKbDocument',
  'reindexKbDocument',
]);

/** Frequent, storage-free writes that do not count against the demo's write budget. */
const WRITE_EXEMPT: ReadonlySet<ContractName> = new Set<ContractName>([
  'sendTicketTyping',
  'switchWorkspace',
]);

/** Widget fields that would put a demo's widget on other sites. */
const WIDGET_LOCKED_FIELDS = ['allowedOrigins', 'identityMode'] as const;

interface CompiledRoute {
  name: ContractName;
  method: string;
  pattern: RegExp;
}

const ROUTES: readonly CompiledRoute[] = (Object.keys(CONTRACTS) as ContractName[]).map((name) => {
  const c = CONTRACTS[name];
  const source = c.path
    .split('/')
    .map((part) => (part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return { name, method: c.method.toUpperCase(), pattern: new RegExp(`^${source}/?$`) };
});

/** The contract a request targets (null for unknown paths). */
export function operationOf(method: string, path: string): ContractName | null {
  const m = method.toUpperCase();
  return ROUTES.find((r) => r.method === m && r.pattern.test(path))?.name ?? null;
}

const WORKSPACE_PATH = /^\/api\/v1\/workspaces\/([0-9A-HJKMNP-TV-Z]{26})(?:\/|$)/;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DAY_MS = 86_400_000;

export interface DemoGateDeps {
  repo: DemoSystemRepository;
  limits: DemoLimits;
  quotas: QuotaStore;
  clock: Clock;
  tokens: AccessTokens;
  audit: AuditService;
  logger: Logger;
  /** Platform daily request budget per provider (AI config): live demo calls count against it. */
  providerBudgets: Readonly<Record<AiProvider, number>>;
}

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
  private simulated: SimulatedMailHandler | null = null;

  constructor(private readonly deps: DemoGateDeps) {
    // Short TTLs: budgets are enforced atomically in Mongo, the cache only spares the lookup.
    this.byWorkspace = new TtlCache(10_000, 5_000);
    this.byUser = new TtlCache(10_000, 5_000);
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
    for (const u of session.userIds) this.byUser.delete(u);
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

  /** Router-level middleware; mounted before every route of the API router. */
  readonly guard: RequestHandler = (req, _res, next) => {
    this.check(req).then(
      () => {
        next();
      },
      (err: unknown) => {
        next(err);
      },
    );
  };

  private async bearerUser(req: Request): Promise<string | null> {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const token = header.slice(7).trim();
    if (token.startsWith('rs_')) return null; // API keys and widget credentials
    try {
      return (await this.deps.tokens.verify(token)).userId;
    } catch {
      return null; // the route's own guard answers 401
    }
  }

  private async check(req: Request): Promise<void> {
    if (!this.deps.limits.enabled) return;
    const path = `${req.baseUrl}${req.path}`;
    const workspaceId = WORKSPACE_PATH.exec(path)?.[1];
    if (!workspaceId) {
      const op = operationOf(req.method, path);
      if (!op || !DENIED_FOR_DEMO_ACCOUNTS.has(op)) return;
      const userId = await this.bearerUser(req);
      const session = userId ? await this.sessionOfUser(userId) : null;
      if (!session || !userId) return;
      await this.blocked(session, userId, op, req);
      throw restricted();
    }

    const op = operationOf(req.method, path);
    let session: DemoSessionDoc | null;
    try {
      session = await this.sessionOfWorkspace(workspaceId);
    } catch (err) {
      // Registry unreachable: reads stay available; anything a demo might be refused fails closed.
      if (WRITE_METHODS.has(req.method.toUpperCase())) throw err;
      this.deps.logger.warn({ err }, 'demo registry lookup failed; read allowed');
      return;
    }
    if (!session) return; // a real workspace: nothing changes
    const userId = await this.bearerUser(req);
    // Only the demo's own accounts are affected; others get the normal 401/404 from the route.
    if (!userId || !session.userIds.includes(userId)) return;
    if (!this.live(session)) throw AppError.notFound();
    if (op && DENIED_IN_DEMO.has(op)) {
      await this.blocked(session, userId, op, req);
      throw restricted();
    }
    if (op === 'updateWidgetSettings' && req.body && typeof req.body === 'object') {
      const body = req.body as Record<string, unknown>;
      if (WIDGET_LOCKED_FIELDS.some((f) => f in body)) {
        await this.blocked(session, userId, op, req);
        throw restricted();
      }
    }
    if (!WRITE_METHODS.has(req.method.toUpperCase()) || (op && WRITE_EXEMPT.has(op))) return;
    if (!(await this.deps.repo.take(session._id, 'writes', this.deps.limits.writesPerDemo))) {
      throw new AppError(
        429,
        'RATE_LIMITED',
        'This demo reached its change limit; start a new demo or create your own workspace',
      );
    }
    if (op && KB_WRITES.has(op)) {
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

  private async blocked(
    session: DemoSessionDoc,
    userId: string,
    op: ContractName,
    req: Request,
  ): Promise<void> {
    try {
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
        if (!this.deps.limits.enabled) return inner.send(message);
        if (isDemoAddress(message.to)) {
          this.deps.logger.info({ tag: message.tag }, 'demo: mail to a demo account dropped');
          return;
        }
        const session = message.workspaceId
          ? await this.sessionOfWorkspace(message.workspaceId)
          : null;
        if (!session) return inner.send(message);
        if (this.simulated) await this.simulated(session, message);
      },
    };
  }

  // ---------------------------------------------------------------- outbound HTTP

  /** Refuses every outbound call made inside a demo workspace's scope (webhooks, tools). */
  guardHttp(inner: SafeHttpClient): SafeHttpClient {
    const refuse = async () => {
      if (this.deps.limits.enabled && (await this.demoInScope())) {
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
   * not touched here (the demo provider wrapper accounts for live calls itself), so a demo never
   * uses a tenant's fair share or the shared busy pool, and a recorded response costs nothing.
   */
  wrapAiQuotas(inner: QuotaStore): QuotaStore {
    const isDemoKey = async (key: string) =>
      this.deps.limits.enabled && key.startsWith('ai:provider:') && (await this.demoInScope());
    return {
      reserve: async (key, windowMs, limit, now) =>
        (await isDemoKey(key)) ? true : inner.reserve(key, windowMs, limit, now),
      refund: async (key, windowMs, now) => {
        if (!(await isDemoKey(key))) await inner.refund(key, windowMs, now);
      },
      hit: (key, windowMs, now) => inner.hit(key, windowMs, now),
      peek: (key, windowMs, now) => inner.peek(key, windowMs, now),
      mark: (key, ttlMs, now) => inner.mark(key, ttlMs, now),
      has: (key, now) => inner.has(key, now),
    };
  }

  /** Wraps each provider: demo scopes spend the demo budget, then get recorded responses. */
  wrapProviders(providers: readonly LlmProvider[]): LlmProvider[] {
    return providers.map((p) => ({
      id: p.id,
      model: p.model,
      complete: async (req: LlmRequest, signal: AbortSignal): Promise<LlmResult> => {
        const session = this.deps.limits.enabled ? await this.demoInScope() : null;
        if (!session) return p.complete(req, signal);
        if (await this.reserveLive(session, p.id)) {
          try {
            return await p.complete(req, signal);
          } catch (err) {
            await this.deps.repo.give(session._id, 'liveAiCalls');
            throw err;
          }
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

  /** One live call: the demo's own budget, the daily demo pool and the platform budget. */
  private async reserveLive(session: DemoSessionDoc, provider: AiProvider): Promise<boolean> {
    const { quotas, limits } = this.deps;
    const now = this.deps.clock.now().getTime();
    if (!(await this.deps.repo.take(session._id, 'liveAiCalls', limits.aiCallsPerDemo))) {
      return false;
    }
    if (!(await quotas.reserve('demo:ai:day', DAY_MS, limits.aiCallsPerDay, now))) {
      await this.deps.repo.give(session._id, 'liveAiCalls');
      return false;
    }
    const platform = `ai:provider:${provider}`;
    if (!(await quotas.reserve(platform, DAY_MS, this.deps.providerBudgets[provider], now))) {
      await quotas.refund('demo:ai:day', DAY_MS, now);
      await this.deps.repo.give(session._id, 'liveAiCalls');
      return false;
    }
    return true;
  }
}
