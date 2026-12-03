import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { AiProvider, AiPurpose } from '@resolve/shared';
import type { Logger } from 'pino';
import type * as z from 'zod';
import type { Clock } from '../../infra/clock.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import type { ChainAttempt, ChainResult, ProviderChain } from './providers/chain.js';
import type { AiRepository } from './repository.js';
import { toObjectId } from './repository.js';
import {
  AI_OPS_METRIC,
  AI_TOKENS_IN_METRIC,
  AI_TOKENS_OUT_METRIC,
  AI_WIDGET_OPS_METRIC,
  utcDay,
  widgetQuota,
  type AiSettingsRepository,
  type AiSlice,
} from './settings-repository.js';

/*
 * Purpose-level gateway (ARCHITECTURE 9): consent -> provider allowlist -> response cache ->
 * per-workspace daily quota (atomic reservation, refunded when no provider answered) ->
 * provider chain -> token accounting -> call log (metadata only) -> cache. Callers pass a prompt
 * that is ALREADY redacted; nothing here logs or stores prompt text.
 */

/** Purpose time budgets (ADR-0010). */
export const PURPOSE_BUDGET: Readonly<Record<AiPurpose, { budgetMs: number; firstMs?: number }>> = {
  triage: { budgetMs: 8_000, firstMs: 5_000 },
  draft: { budgetMs: 15_000 },
  verify: { budgetMs: 8_000 },
  /** AI-first widget chat (ADR-0019): the visitor waits, so a tight budget; a late answer hands over. */
  chat: { budgetMs: 7_000, firstMs: 5_000 },
};

export interface GatewaySettings {
  enabled: boolean;
  /** Allowed providers after opt-ins (fallback order is fixed by the chain). */
  providers: readonly AiProvider[];
  logRetentionDays: number;
}

export interface GatewayRequest<T> {
  workspaceId: WorkspaceId;
  purpose: AiPurpose;
  ticketId: string | null;
  promptVersion: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  temperature: number;
  settings: GatewaySettings;
  redaction: { applied: boolean; counts: Record<string, number> };
  /** Skip the cache lookup (an explicit "regenerate"). */
  bypassCache?: boolean;
  /** Counter to charge (default main); widget traffic never uses the main quota. */
  slice?: AiSlice;
  requestId?: string | null;
  /** Tighter time budget for this request (never above the purpose budget). */
  budgetMs?: number;
}

export type GatewayResult<T> =
  | {
      ok: true;
      data: T;
      provider: AiProvider;
      model: string;
      cached: boolean;
      tokensIn: number;
      tokensOut: number;
      callId: string;
    }
  | {
      ok: false;
      reason: 'disabled' | 'quota_exceeded' | 'unavailable' | 'invalid_output';
      callId: string | null;
    };

export function promptHash(purpose: string, version: string, system: string, user: string): string {
  return createHash('sha256')
    .update(`${purpose}\u0000${version}\u0000${system}\u0000${user}`)
    .digest('hex');
}

/** Cache key: (workspace is the document's own field) prompt hash + provider model. */
export function cacheKey(hash: string, provider: AiProvider, model: string): string {
  return createHash('sha256').update(`${hash}\u0000${provider}\u0000${model}`).digest('hex');
}

/** Counter and limit for a slice: widget work has its own counter and a fraction of the quota. */
function sliceLimit(slice: AiSlice, quota: number): { metric: string; limit: number } {
  return slice === 'widget'
    ? { metric: AI_WIDGET_OPS_METRIC, limit: widgetQuota(quota) }
    : { metric: AI_OPS_METRIC, limit: quota };
}

export class AiGateway {
  constructor(
    private readonly deps: {
      chain: ProviderChain;
      repo: AiRepository;
      settings: AiSettingsRepository;
      clock: Clock;
      logger: Logger;
      /** Models tried first per purpose and provider (drafts: gpt-oss-120b before 20b). */
      purposeModels?: Partial<Record<AiPurpose, Partial<Record<AiProvider, readonly string[]>>>>;
      /**
       * Operator switch (RS-M6), checked again here so no caller can reach a provider while
       * tenant AI is off, even with settings read before the switch changed.
       */
      operatorAllows?: (ws: WorkspaceId) => Promise<boolean>;
    },
  ) {}

  get chain(): ProviderChain {
    return this.deps.chain;
  }

  /** Allowed AND configured providers, in chain order. */
  usable(allowed: readonly AiProvider[]): AiProvider[] {
    return this.deps.chain.order(allowed).map((p) => p.id);
  }

  /** Whether the workspace has an AI operation left today (pre-check before queueing work). */
  async hasQuota(ws: WorkspaceId, slice: AiSlice = 'main'): Promise<boolean> {
    const day = utcDay(this.deps.clock.now());
    const [quota, usage] = await Promise.all([
      this.deps.settings.dailyQuota(ws),
      this.deps.settings.usage(ws, day),
    ]);
    const { metric, limit } = sliceLimit(slice, quota);
    return (usage[metric] ?? 0) < limit;
  }

  async run<T>(req: GatewayRequest<T>): Promise<GatewayResult<T>> {
    if (!req.settings.enabled) return { ok: false, reason: 'disabled', callId: null };
    const ws = req.workspaceId;
    if (this.deps.operatorAllows && !(await this.deps.operatorAllows(ws))) {
      return { ok: false, reason: 'disabled', callId: null };
    }
    const started = performance.now();
    const models = this.deps.purposeModels?.[req.purpose];
    const ladder = this.deps.chain.ladder(req.settings.providers, models);
    const hash = promptHash(req.purpose, req.promptVersion, req.system, req.user);

    // Without redaction prompts and outputs carry raw personal data: never cached (review M8).
    const cacheable = req.redaction.applied;
    if (!req.bypassCache && cacheable && ladder.length > 0) {
      const keys = ladder.map((l) => cacheKey(hash, l.provider.id, l.model));
      const hits = await this.deps.repo.cacheLookup(ws, keys);
      // Prefer the earliest provider in chain order that has a cached answer.
      for (const key of keys) {
        const hit = hits.find((h) => h.key === key);
        const parsed = hit ? req.schema.safeParse(hit.response) : undefined;
        if (hit && parsed?.success) {
          const callId = await this.log(req, {
            outcome: 'cached',
            provider: hit.provider,
            model: hit.model,
            attempts: [],
            tokensIn: 0,
            tokensOut: 0,
            started,
          });
          return {
            ok: true,
            data: parsed.data,
            provider: hit.provider,
            model: hit.model,
            cached: true,
            tokensIn: 0,
            tokensOut: 0,
            callId,
          };
        }
      }
    }

    const day = utcDay(this.deps.clock.now());
    const slice = req.slice ?? 'main';
    const { metric, limit } = sliceLimit(slice, await this.deps.settings.dailyQuota(ws));
    if (!(await this.deps.settings.reserve(ws, day, metric, limit))) {
      const callId = await this.log(req, {
        outcome: 'quota_exceeded',
        provider: null,
        model: null,
        attempts: [],
        tokensIn: 0,
        tokensOut: 0,
        started,
      });
      return { ok: false, reason: 'quota_exceeded', callId };
    }

    const purposeBudget = PURPOSE_BUDGET[req.purpose];
    const budgetMs =
      req.budgetMs !== undefined
        ? Math.max(1, Math.min(purposeBudget.budgetMs, Math.floor(req.budgetMs)))
        : purposeBudget.budgetMs;
    const budget = {
      budgetMs,
      ...(purposeBudget.firstMs ? { firstMs: Math.min(purposeBudget.firstMs, budgetMs) } : {}),
    };
    let result: ChainResult<T>;
    try {
      result = await this.deps.chain.run(
        req.settings.providers,
        {
          system: req.system,
          messages: [{ role: 'user', content: req.user }],
          json: true,
          maxTokens: req.maxTokens,
          temperature: req.temperature,
        },
        req.schema,
        {
          budgetMs: budget.budgetMs,
          ...(budget.firstMs ? { firstProviderMaxMs: budget.firstMs } : {}),
          ...(models ? { models } : {}),
          workspaceId: ws,
          slice,
        },
      );
    } catch (err) {
      // The operation did not happen (re-review 3): the reserved unit goes back before the error.
      await this.deps.settings.refund(ws, day, metric).catch((refundErr: unknown) => {
        this.deps.logger.warn({ err: refundErr, workspaceId: ws }, 'ai quota refund failed');
      });
      throw err;
    }
    await this.account(ws, day, result.tokensIn, result.tokensOut);

    if (!result.ok) {
      // No provider produced a usable answer: the operation did not happen, give the unit back.
      await this.deps.settings.refund(ws, day, metric);
      const callId = await this.log(req, {
        outcome: result.reason,
        provider: null,
        model: null,
        attempts: result.attempts,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        started,
      });
      return { ok: false, reason: result.reason, callId };
    }

    if (cacheable)
      await this.deps.repo
        .cacheStore(ws, {
          key: cacheKey(hash, result.provider, result.model),
          purpose: req.purpose,
          provider: result.provider,
          model: result.model,
          response: result.data,
          createdAt: this.deps.clock.now(),
        })
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, workspaceId: ws }, 'ai cache write failed');
        });
    const callId = await this.log(req, {
      outcome: 'ok',
      provider: result.provider,
      model: result.model,
      attempts: result.attempts,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      started,
    });
    return {
      ok: true,
      data: result.data,
      provider: result.provider,
      model: result.model,
      cached: false,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      callId,
    };
  }

  /** Adds citation stats to a logged draft call. */
  async recordCitations(
    ws: WorkspaceId,
    callId: string,
    citations: { total: number; valid: number },
  ): Promise<void> {
    await this.deps.repo.setCallCitations(ws, callId, citations).catch((err: unknown) => {
      this.deps.logger.warn({ err, workspaceId: ws }, 'ai call log update failed');
    });
  }

  private async account(ws: WorkspaceId, day: string, tokensIn: number, tokensOut: number) {
    try {
      await this.deps.settings.add(ws, day, AI_TOKENS_IN_METRIC, tokensIn);
      await this.deps.settings.add(ws, day, AI_TOKENS_OUT_METRIC, tokensOut);
    } catch (err) {
      this.deps.logger.warn({ err, workspaceId: ws }, 'ai token accounting failed');
    }
  }

  private async log<T>(
    req: GatewayRequest<T>,
    e: {
      outcome: 'ok' | 'cached' | 'invalid_output' | 'unavailable' | 'quota_exceeded';
      provider: AiProvider | null;
      model: string | null;
      attempts: ChainAttempt[];
      tokensIn: number;
      tokensOut: number;
      started: number;
    },
  ): Promise<string> {
    const now = this.deps.clock.now();
    const days = Math.min(90, Math.max(1, req.settings.logRetentionDays));
    try {
      return await this.deps.repo.insertCall(req.workspaceId, {
        purpose: req.purpose,
        ticketId: req.ticketId ? toObjectId(req.ticketId) : null,
        promptVersion: req.promptVersion,
        provider: e.provider,
        model: e.model,
        outcome: e.outcome,
        attempts: e.attempts,
        tokensIn: e.tokensIn,
        tokensOut: e.tokensOut,
        latencyMs: Math.max(0, Math.round(performance.now() - e.started)),
        redaction: req.redaction,
        citations: null,
        requestId: req.requestId ?? null,
        createdAt: now,
        expiresAt: new Date(now.getTime() + days * 86_400_000),
      });
    } catch (err) {
      // The call log must never break the ticket flow.
      this.deps.logger.warn({ err, workspaceId: req.workspaceId }, 'ai call log write failed');
      return '';
    }
  }
}
