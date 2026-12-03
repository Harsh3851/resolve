import { setTimeout as sleep } from 'node:timers/promises';
import { AI_PROVIDERS, type AiProvider } from '@resolve/shared';
import type * as z from 'zod';
import { backoffDelayMs } from '../../../infra/resilience/backoff.js';
import { CircuitBreaker, CircuitOpenError } from '../../../infra/resilience/circuit-breaker.js';
import { ProviderError, type LlmMessage, type LlmProvider, type LlmRequest } from './types.js';

/*
 * Provider chain (ADR-0010): the workspace's allowed providers in the fixed order Groq, Gemini,
 * Workers AI, each behind its own circuit breaker and platform daily budget. Within the purpose
 * time budget (triage 8 s, draft 15 s) every call gets min(provider timeout, remaining budget);
 * a transient failure (429, 5xx, timeout, network) is retried once on the same provider after
 * equal-jitter backoff or the provider's short Retry-After, then the chain falls through to the
 * next provider. Output is parsed as JSON and validated with zod; invalid output gets ONE repair
 * attempt on the same provider, then the next provider. A provider that is not allowed for the
 * workspace is never called, not even as a fallback.
 */

export type AttemptOutcome =
  | 'ok'
  | 'timeout'
  | 'rate_limited'
  | 'server_error'
  | 'network_error'
  | 'auth_error'
  | 'bad_request'
  | 'invalid_output'
  | 'circuit_open'
  | 'budget_exhausted';

export interface ChainAttempt {
  provider: AiProvider;
  model: string;
  outcome: AttemptOutcome;
  latencyMs: number;
  status: number | null;
}

export type ChainResult<T> =
  | {
      ok: true;
      data: T;
      provider: AiProvider;
      model: string;
      tokensIn: number;
      tokensOut: number;
      attempts: ChainAttempt[];
    }
  | {
      ok: false;
      reason: 'unavailable' | 'invalid_output';
      tokensIn: number;
      tokensOut: number;
      attempts: ChainAttempt[];
    };

/** Tokens one granted call took from the budget (its estimate), settled once it ran. */
export interface BudgetGrant {
  /** Charges `tokens` instead of the estimate (more is added, the rest given back). */
  settle(tokens: number): Promise<void>;
}

/** Platform-wide daily request (and token) budget per provider (kept below the free tiers). */
export interface ProviderBudget {
  /**
   * One request of `provider` today, platform-wide AND within the workspace's fair share; false
   * as well when the token budget (platform, workspace share or busy pool) cannot fit
   * `estimatedTokens` more. A grant (instead of `true`) holds the estimate until settled.
   */
  reserve(
    provider: AiProvider,
    workspaceId?: string,
    slice?: 'main' | 'widget',
    estimatedTokens?: number,
  ): Promise<boolean | BudgetGrant>;
}

/** Operator signal (observability/alerts.ts): logged, and mailed at most hourly per key. */
export type ChainAlert = (key: string, subject: string, details: Record<string, unknown>) => void;

/** How long one provider's credential failure stays reported before it is reported again. */
export const AUTH_ALERT_WINDOW_MS = 15 * 60_000;
/** A failing budget store is logged at most once per provider per window (round 4). */
export const BUDGET_WARN_WINDOW_MS = 60_000;

/** Rough token count of a request (4 characters a token) plus its completion cap. */
export function estimateTokens(req: Pick<LlmRequest, 'system' | 'messages' | 'maxTokens'>): number {
  const chars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
  return Math.ceil(chars / 4) + req.maxTokens;
}

export interface ChainOptions {
  providers: readonly LlmProvider[];
  budget: ProviderBudget;
  /** Upper bound of one provider call (each call also gets the remaining purpose budget). */
  providerTimeoutMs: number;
  /** Longest wait before the single same-provider retry (longer Retry-After: next provider). */
  maxRetryWaitMs?: number;
  breakerOpenMs?: number;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  /**
   * Rejected credentials (401/403: a bad, revoked or expired key) take AI down for every tenant;
   * they are reported here once per provider per AUTH_ALERT_WINDOW_MS.
   */
  alert?: ChainAlert;
  /** Warns when the budget store fails (a refusal that is an outage, not an exhausted budget). */
  logger?: { warn: (obj: Record<string, unknown>, msg: string) => void };
}

export interface RunOptions {
  /** Purpose time budget in ms. */
  budgetMs: number;
  /** Cap for the first provider (triage: 5 s of 8 s, leaving time for a fallback). */
  firstProviderMaxMs?: number;
  /**
   * Models to try per provider, in order (e.g. drafts: gpt-oss-120b, then the default 20b).
   * Missing: the provider's default model only. Each model has its own breaker, since free-tier
   * rate limits are per model.
   */
  models?: Partial<Record<AiProvider, readonly string[]>>;
  /** Workspace whose fair share of the provider budget the attempts use. */
  workspaceId?: string;
  /** Widget-originated work uses a separate, smaller slice of that share. */
  slice?: 'main' | 'widget';
}

/** A client-side refusal (400/422, content block): not a dependency failure for the breaker. */
class ClientRefusal {
  constructor(readonly error: ProviderError) {}
}

/** Wraps a short Retry-After so the breaker counts the failure without opening for it. */
class ShortRetry extends Error {
  constructor(readonly inner: ProviderError) {
    super(inner.message);
  }
}

const MIN_CALL_MS = 250;

/** Extracts the JSON object from model text (tolerates code fences and stray prose). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return undefined;
    try {
      return JSON.parse(candidate.slice(start, end + 1)) as unknown;
    } catch {
      return undefined;
    }
  }
}

function repairMessage(issues: readonly z.core.$ZodIssue[] | null): string {
  const list = (issues ?? [])
    .slice(0, 8)
    .map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
  return [
    'Your previous answer was not valid JSON for the required shape.',
    list ? `Problems:\n${list}` : 'It could not be parsed as a JSON object.',
    'Reply again with only the corrected JSON object.',
  ].join('\n');
}

export class ProviderChain {
  private readonly byId: ReadonlyMap<AiProvider, LlmProvider>;
  /** One breaker per provider and model (`groq:openai/gpt-oss-20b`). */
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<unknown>;
  private readonly maxRetryWaitMs: number;
  /** Last time a credential failure was reported, per provider. */
  private readonly authReported = new Map<AiProvider, number>();
  /** Last time a budget-store failure was logged, per provider. */
  private readonly budgetWarned = new Map<AiProvider, number>();

  constructor(private readonly opts: ChainOptions) {
    this.byId = new Map(opts.providers.map((p) => [p.id, p]));
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.sleep = opts.sleep ?? ((ms) => sleep(ms));
    this.maxRetryWaitMs = opts.maxRetryWaitMs ?? 2_000;
  }

  private breaker(id: AiProvider, model: string): CircuitBreaker {
    const key = `${id}:${model}`;
    let b = this.breakers.get(key);
    if (!b) {
      b = new CircuitBreaker(`ai:${key}`, {
        now: this.now,
        ...(this.opts.breakerOpenMs !== undefined ? { openMs: this.opts.breakerOpenMs } : {}),
      });
      this.breakers.set(key, b);
    }
    return b;
  }

  /** Providers the server has credentials for. */
  get configured(): AiProvider[] {
    return AI_PROVIDERS.filter((id) => this.byId.has(id));
  }

  modelOf(id: AiProvider): string | undefined {
    return this.byId.get(id)?.model;
  }

  /** Closes every breaker (tests; an operator "retry now" after a provider incident). */
  resetBreakers(): void {
    this.breakers.clear();
  }

  /** Breaker state of a provider's model (default model when omitted). */
  breakerState(id: AiProvider, model?: string): string | undefined {
    const m = model ?? this.byId.get(id)?.model;
    if (!m || !this.byId.has(id)) return undefined;
    return this.breaker(id, m).state;
  }

  /** The (provider, model) pairs a run would try, in order. */
  ladder(
    allowed: readonly AiProvider[],
    models?: Partial<Record<AiProvider, readonly string[]>>,
  ): { provider: LlmProvider; model: string }[] {
    return this.order(allowed).flatMap((provider) => {
      const list = [...(models?.[provider.id] ?? []), provider.model];
      return [...new Set(list)].map((model) => ({ provider, model }));
    });
  }

  /** The order a run would try, for an allowed set (configured providers only). */
  order(allowed: readonly AiProvider[]): LlmProvider[] {
    return AI_PROVIDERS.filter((id) => allowed.includes(id))
      .map((id) => this.byId.get(id))
      .filter((p): p is LlmProvider => p !== undefined);
  }

  async run<T>(
    allowed: readonly AiProvider[],
    req: LlmRequest,
    schema: z.ZodType<T>,
    opts: RunOptions,
  ): Promise<ChainResult<T>> {
    const deadline = this.now() + opts.budgetMs;
    const attempts: ChainAttempt[] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    const ladder = this.ladder(allowed, opts.models);

    // A provider whose key was rejected in this run is not tried again with another model: the
    // key is per provider, so a second model can only fail the same way (wasted call).
    const rejected = new Set<AiProvider>();

    for (const [index, { provider, model }] of ladder.entries()) {
      if (rejected.has(provider.id)) continue;
      const breaker = this.breaker(provider.id, model);
      let retries = 1;
      let repairs = 1;
      let messages: readonly LlmMessage[] = req.messages;
      const record = (outcome: AttemptOutcome, started: number, status: number | null = null) => {
        attempts.push({
          provider: provider.id,
          model,
          outcome,
          latencyMs: Math.max(0, Math.round(this.now() - started)),
          status,
        });
      };

      for (;;) {
        const started = this.now();
        const remaining = deadline - started;
        if (remaining < MIN_CALL_MS) {
          return { ok: false, reason: this.failureReason(attempts), tokensIn, tokensOut, attempts };
        }
        if (breaker.state === 'open') {
          record('circuit_open', started);
          break;
        }
        const estimate = estimateTokens({ system: req.system, messages, maxTokens: req.maxTokens });
        // A budget store that fails (re-review 3) refuses like an exhausted budget: no provider
        // call without a reservation, and the run ends as a failure the gateway refunds.
        const grant = await this.opts.budget
          .reserve(provider.id, opts.workspaceId, opts.slice, estimate)
          .catch((err: unknown) => {
            this.warnBudgetFailure(provider.id, err);
            return false as const;
          });
        if (grant === false) {
          record('budget_exhausted', started);
          break;
        }
        // What a failed call costs (review M1): a timeout, 5xx, 429 or dropped connection may
        // still have been processed, so at least the prompt is charged; a refused key or
        // request, or an open circuit, costs nothing.
        const promptEstimate = Math.max(0, estimate - req.maxTokens);
        const settle = (tokens: number) => this.settle(grant, tokens);
        const perCall = Math.min(
          this.opts.providerTimeoutMs,
          remaining,
          index === 0 && opts.firstProviderMaxMs !== undefined
            ? opts.firstProviderMaxMs
            : Number.POSITIVE_INFINITY,
        );
        let text: string;
        try {
          const result = await breaker.run(async () => {
            const controller = new AbortController();
            const timer = setTimeout(() => {
              controller.abort();
            }, perCall);
            try {
              return await provider.complete({ ...req, messages, model }, controller.signal);
            } catch (err) {
              // One tenant's refused content must not open the breaker for everyone (L2).
              if (err instanceof ProviderError && err.kind === 'bad_request') {
                return new ClientRefusal(err);
              }
              if (
                err instanceof ProviderError &&
                err.retryAfterMs !== undefined &&
                err.retryAfterMs <= this.maxRetryWaitMs
              ) {
                throw new ShortRetry(err);
              }
              throw err;
            } finally {
              clearTimeout(timer);
            }
          });
          if (result instanceof ClientRefusal) throw result.error;
          tokensIn += result.tokensIn;
          tokensOut += result.tokensOut;
          // A response without usage is charged its estimate, never zero.
          const used = result.tokensIn + result.tokensOut;
          await settle(used > 0 ? used : estimate);
          text = result.text;
        } catch (raw) {
          const err = raw instanceof ShortRetry ? raw.inner : raw;
          if (err instanceof CircuitOpenError) {
            await settle(0);
            record('circuit_open', started);
            break;
          }
          if (!(err instanceof ProviderError)) {
            await settle(promptEstimate);
            record('network_error', started);
            break;
          }
          await settle(
            err.kind === 'auth_error' || err.kind === 'bad_request' ? 0 : promptEstimate,
          );
          const outcome: AttemptOutcome = err.kind === 'bad_response' ? 'invalid_output' : err.kind;
          record(outcome, started, err.status);
          if (err.kind === 'auth_error') {
            rejected.add(provider.id);
            this.reportAuthError(provider.id, err.status);
            break;
          }
          // A timeout already used its slice of the budget: go straight to the next provider.
          if (err.transient && err.kind !== 'timeout' && retries > 0) {
            retries--;
            const wait =
              err.retryAfterMs ??
              backoffDelayMs(1, { baseMs: 400, capMs: 1_000, random: this.random });
            if (wait <= this.maxRetryWaitMs && this.now() + wait + MIN_CALL_MS < deadline) {
              await this.sleep(wait);
              continue;
            }
          }
          break;
        }

        const parsed = schema.safeParse(extractJson(text));
        if (parsed.success) {
          record('ok', started);
          return {
            ok: true,
            data: parsed.data,
            provider: provider.id,
            model,
            tokensIn,
            tokensOut,
            attempts,
          };
        }
        record('invalid_output', started);
        if (repairs > 0) {
          repairs--;
          messages = [
            ...req.messages,
            { role: 'assistant', content: text.slice(0, 4_000) },
            { role: 'user', content: repairMessage(parsed.error.issues) },
          ];
          continue;
        }
        break;
      }
    }
    return { ok: false, reason: this.failureReason(attempts), tokensIn, tokensOut, attempts };
  }

  /** Token accounting never breaks a call (the budget errs towards allowing). */
  private async settle(grant: boolean | BudgetGrant, tokens: number): Promise<void> {
    if (typeof grant !== 'object') return;
    try {
      await grant.settle(tokens);
    } catch {
      // A failed counter write only leaves the estimate charged for the day.
    }
  }

  /** Logs a budget-store failure, at most once per provider per BUDGET_WARN_WINDOW_MS. */
  private warnBudgetFailure(provider: AiProvider, err: unknown): void {
    const at = this.now();
    const last = this.budgetWarned.get(provider);
    if (last !== undefined && at - last < BUDGET_WARN_WINDOW_MS) return;
    this.budgetWarned.set(provider, at);
    this.opts.logger?.warn(
      { err, provider },
      'ai provider budget store failed; calls on this provider are refused until it recovers',
    );
  }

  /** Reports a provider's rejected credentials, at most once per window (bad or revoked key). */
  private reportAuthError(provider: AiProvider, status: number | null): void {
    const at = this.now();
    const last = this.authReported.get(provider);
    if (last !== undefined && at - last < AUTH_ALERT_WINDOW_MS) return;
    this.authReported.set(provider, at);
    this.opts.alert?.(
      `ai:auth:${provider}`,
      `AI provider ${provider} rejected the API key; AI is unavailable on it for every workspace`,
      {
        provider,
        status: status ?? 'none',
        action: `check or rotate the ${provider} API key (Render environment), then redeploy`,
      },
    );
  }

  private failureReason(attempts: readonly ChainAttempt[]): 'unavailable' | 'invalid_output' {
    return attempts.length > 0 && attempts.every((a) => a.outcome === 'invalid_output')
      ? 'invalid_output'
      : 'unavailable';
  }
}
