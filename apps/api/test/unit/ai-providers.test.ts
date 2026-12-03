import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { DEFAULT_AI_CONFIG } from '../../src/config/ai-config.js';
import {
  fairShareBudget,
  RESERVE_SHARE,
  WIDGET_TOKEN_SLICE_SHARE,
} from '../../src/modules/ai/compose.js';
import { CircuitBreaker, CircuitOpenError } from '../../src/infra/resilience/circuit-breaker.js';
import {
  GeminiProvider,
  geminiThinkingConfig,
  GroqProvider,
  WorkersAiProvider,
} from '../../src/modules/ai/providers/adapters.js';
import {
  BUDGET_WARN_WINDOW_MS,
  estimateTokens,
  extractJson,
  ProviderChain,
  type BudgetGrant,
  type ProviderBudget,
} from '../../src/modules/ai/providers/chain.js';
import { parseRetryAfter } from '../../src/modules/ai/providers/http.js';
import { AiGateway } from '../../src/modules/ai/gateway.js';
import type { AiRepository } from '../../src/modules/ai/repository.js';
import type { AiSettingsRepository } from '../../src/modules/ai/settings-repository.js';
import type { WorkspaceId } from '../../src/infra/tenancy/context.js';
import {
  ProviderError,
  type FetchLike,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
} from '../../src/modules/ai/providers/types.js';

/**
 * Provider adapters against recorded response shapes (no network) and the provider chain:
 * fallback on 429/5xx/timeouts/malformed output, one repair attempt, Retry-After, allowlist,
 * circuit breaker and the platform budget.
 */

/** Narrows a value the test has just asserted to exist. */
function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a value');
  return v;
}

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function recorder(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Captured[] = [];
  const fetchImpl: FetchLike = (url, init) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(typeof init.body === 'string' ? init.body : '') as unknown,
    });
    return Promise.resolve(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }),
    );
  };
  return { calls, fetchImpl };
}

const REQ: LlmRequest = {
  system: 'SYSTEM PROMPT',
  messages: [{ role: 'user', content: 'USER PROMPT' }],
  json: true,
  maxTokens: 100,
  temperature: 0,
};
const signal = () => new AbortController().signal;

describe('adapters (recorded responses)', () => {
  it('Groq: OpenAI-compatible body, key only in the Authorization header, usage parsed', async () => {
    const { calls, fetchImpl } = recorder(200, {
      model: 'openai/gpt-oss-20b',
      choices: [{ message: { role: 'assistant', content: '{"a":1}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    });
    const p = new GroqProvider('gsk_test_key_0123456789', 'openai/gpt-oss-20b', fetchImpl);
    const r = await p.complete(REQ, signal());
    expect(r).toEqual({
      text: '{"a":1}',
      model: 'openai/gpt-oss-20b',
      tokensIn: 120,
      tokensOut: 40,
    });
    const c = must(calls[0]);
    expect(c.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(c.url).not.toContain('gsk_');
    expect(c.headers['authorization']).toBe('Bearer gsk_test_key_0123456789');
    expect(c.body).toMatchObject({
      model: 'openai/gpt-oss-20b',
      messages: [
        { role: 'system', content: 'SYSTEM PROMPT' },
        { role: 'user', content: 'USER PROMPT' },
      ],
      response_format: { type: 'json_object' },
      reasoning_effort: 'low',
    });
    // The payload is exactly the request: nothing else from the server is added to it.
    expect(JSON.stringify(c.body)).not.toContain('gsk_');
  });

  it('Gemini: x-goog-api-key header, systemInstruction, JSON mime type, usage parsed', async () => {
    const { calls, fetchImpl } = recorder(200, {
      candidates: [
        { content: { parts: [{ text: '{"a":2}' }], role: 'model' }, finishReason: 'STOP' },
      ],
      usageMetadata: { promptTokenCount: 19, candidatesTokenCount: 21 },
      modelVersion: 'gemini-3.1-flash-lite',
    });
    const p = new GeminiProvider('AQ.test-key-0123456789', 'gemini-3.1-flash-lite', fetchImpl);
    const r = await p.complete(REQ, signal());
    expect(r).toEqual({
      text: '{"a":2}',
      model: 'gemini-3.1-flash-lite',
      tokensIn: 19,
      tokensOut: 21,
    });
    const c = must(calls[0]);
    expect(c.url).toContain('/models/gemini-3.1-flash-lite:generateContent');
    expect(c.url).not.toContain('key=');
    expect(c.headers['x-goog-api-key']).toBe('AQ.test-key-0123456789');
    expect(c.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'SYSTEM PROMPT' }] },
      contents: [{ role: 'user', parts: [{ text: 'USER PROMPT' }] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 100 },
    });
  });

  it('Workers AI: account-scoped run URL, object or string responses', async () => {
    const { calls, fetchImpl } = recorder(200, {
      success: true,
      result: { response: { a: 3 }, usage: { prompt_tokens: 10, completion_tokens: 5 } },
    });
    const p = new WorkersAiProvider(
      'acct123456',
      'cf-token-0123456789abcdef',
      '@cf/meta/llama-3.1-8b-instruct',
      fetchImpl,
    );
    const r = await p.complete(REQ, signal());
    expect(r.text).toBe('{"a":3}');
    expect(must(calls[0]).url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acct123456/ai/run/@cf/meta/llama-3.1-8b-instruct',
    );
  });

  it('classifies 429 (with Retry-After), 401, 5xx, 400, empty content and non-JSON bodies', async () => {
    const cases: [
      number,
      unknown,
      Record<string, string>,
      ProviderError['kind'],
      number | undefined,
    ][] = [
      [429, { error: 'slow down' }, { 'retry-after': '7' }, 'rate_limited', 7_000],
      [401, { error: 'bad key' }, {}, 'auth_error', undefined],
      [503, 'upstream', {}, 'server_error', undefined],
      [400, { error: 'bad' }, {}, 'bad_request', undefined],
      [200, { choices: [{ message: { content: '' } }] }, {}, 'bad_response', undefined],
      [200, '<html>', {}, 'bad_response', undefined],
    ];
    for (const [status, body, headers, kind, retry] of cases) {
      const { fetchImpl } = recorder(status, body, headers);
      const p = new GroqProvider('gsk_test_key_0123456789', 'm', fetchImpl);
      const err = await p.complete(REQ, signal()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).kind).toBe(kind);
      expect((err as ProviderError).retryAfterMs).toBe(retry);
      expect((err as ProviderError).message).not.toContain('gsk_');
    }
    // Gemini reports its delay in the body.
    const g = recorder(429, {
      error: {
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '17s' }],
      },
    });
    const err = await new GeminiProvider('AQ.key-0123456789abcdef', 'm', g.fetchImpl)
      .complete(REQ, signal())
      .catch((e: unknown) => e);
    expect((err as ProviderError).retryAfterMs).toBe(17_000);
    // Gemini rejects a bad key with 400 API_KEY_INVALID: an auth error (alerted, no retry).
    const bad = recorder(400, {
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' },
        ],
      },
    });
    const badKey = await new GeminiProvider('AQ.key-0123456789abcdef', 'm', bad.fetchImpl)
      .complete(REQ, signal())
      .catch((e: unknown) => e);
    expect((badKey as ProviderError).kind).toBe('auth_error');
    // Any other 400 stays a refused request.
    const other = recorder(400, { error: { code: 400, status: 'INVALID_ARGUMENT' } });
    const refused = await new GeminiProvider('AQ.key-0123456789abcdef', 'm', other.fetchImpl)
      .complete(REQ, signal())
      .catch((e: unknown) => e);
    expect((refused as ProviderError).kind).toBe('bad_request');
  });

  it('maps an aborted call to a timeout', async () => {
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    const ctl = new AbortController();
    const pending = new GroqProvider('gsk_test_key_0123456789', 'm', fetchImpl).complete(
      REQ,
      ctl.signal,
    );
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('parses Retry-After seconds and dates', () => {
    expect(parseRetryAfter('3')).toBe(3_000);
    expect(parseRetryAfter(new Date(Date.now() + 5_000).toUTCString(), Date.now())).toBeGreaterThan(
      3_000,
    );
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter('999999')).toBe(600_000);
  });
});

type Step = (req: LlmRequest, signal: AbortSignal) => Promise<LlmResult>;
class Fake implements LlmProvider {
  readonly requests: LlmRequest[] = [];
  constructor(
    readonly id: 'groq' | 'gemini' | 'workers-ai',
    private readonly steps: Step[],
    readonly model = `${id}-m`,
  ) {}
  complete(req: LlmRequest, s: AbortSignal): Promise<LlmResult> {
    this.requests.push(req);
    const step = this.steps.shift() ?? ok('{"v":1}');
    return step(req, s);
  }
}
const ok =
  (text: string): Step =>
  () =>
    Promise.resolve({ text, model: 'm', tokensIn: 10, tokensOut: 5 });
const err =
  (kind: ProviderError['kind'], status: number | null, retryAfterMs?: number): Step =>
  () =>
    Promise.reject(new ProviderError(kind, 'groq', kind, status, retryAfterMs));
const hang: Step = (_req, s) =>
  new Promise((_r, reject) => {
    s.addEventListener('abort', () => {
      reject(new ProviderError('timeout', 'groq', 'timeout'));
    });
  });

const schema = z.object({ v: z.number() });
const unlimited: ProviderBudget = { reserve: () => Promise.resolve(true) };

function chain(providers: LlmProvider[], budget: ProviderBudget = unlimited, extra = {}) {
  const sleeps: number[] = [];
  return {
    sleeps,
    chain: new ProviderChain({
      providers,
      budget,
      providerTimeoutMs: 1_000,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      ...extra,
    }),
  };
}

describe('a budget store that fails (re-review 3)', () => {
  const throwing: ProviderBudget = { reserve: () => Promise.reject(new Error('quota store down')) };

  it('makes the chain refuse like an exhausted budget: no provider call, no throw', async () => {
    const groq = new Fake('groq', [ok('{"v":1}')]);
    const { chain: c } = chain([groq], throwing);
    const r = await c.run(['groq'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W' });
    expect(r.ok).toBe(false);
    expect(groq.requests).toHaveLength(0);
    expect(r.attempts.map((a) => a.outcome)).toEqual(['budget_exhausted']);
  });

  it('logs the store failure, at most once per provider per minute', async () => {
    let now = 0;
    const warnings: Record<string, unknown>[] = [];
    const logger = { warn: (obj: Record<string, unknown>) => warnings.push(obj) };
    const { chain: c } = chain([new Fake('groq', [])], throwing, { logger, now: () => now });
    const run = () => c.run(['groq'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W' });
    await run();
    await run();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ provider: 'groq' });
    now += BUDGET_WARN_WINDOW_MS;
    await run();
    expect(warnings).toHaveLength(2);
  });

  it('gives the gateway unit back, also when the chain itself throws', async () => {
    const used = new Map<string, number>();
    const settings = {
      dailyQuota: () => Promise.resolve(10),
      reserve: (_ws: string, _day: string, metric: string, limit: number) => {
        const n = used.get(metric) ?? 0;
        if (n >= limit) return Promise.resolve(false);
        used.set(metric, n + 1);
        return Promise.resolve(true);
      },
      refund: (_ws: string, _day: string, metric: string) => {
        used.set(metric, (used.get(metric) ?? 0) - 1);
        return Promise.resolve();
      },
      add: () => Promise.resolve(),
    } as unknown as AiSettingsRepository;
    const repo = {
      cacheLookup: () => Promise.resolve([]),
      insertCall: () => Promise.resolve('call'),
    } as unknown as AiRepository;
    const logger = { warn: () => undefined } as never;
    const clock = { now: () => new Date(Date.UTC(2026, 11, 3)) };
    const request = {
      workspaceId: 'W' as WorkspaceId,
      purpose: 'triage' as const,
      ticketId: null,
      promptVersion: 'v1',
      system: 's',
      user: 'u',
      schema,
      maxTokens: 100,
      temperature: 0,
      settings: { enabled: true, providers: ['groq' as const], logRetentionDays: 7 },
      redaction: { applied: false, counts: {} },
    };
    const groq = new Fake('groq', [ok('{"v":1}')]);
    const failing = new AiGateway({
      chain: chain([groq], throwing).chain,
      repo,
      settings,
      clock,
      logger,
    });
    expect(await failing.run(request)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(used.get('ai_ops')).toBe(0);
    const broken = chain([groq]).chain;
    vi.spyOn(broken, 'run').mockRejectedValueOnce(new Error('bug'));
    const gateway = new AiGateway({ chain: broken, repo, settings, clock, logger });
    await expect(gateway.run(request)).rejects.toThrow('bug');
    expect(used.get('ai_ops')).toBe(0);
  });
});

describe('provider chain', () => {
  it('retries a 5xx once with jitter on the same provider, then falls back', async () => {
    const groq = new Fake('groq', [err('server_error', 503), err('server_error', 502)]);
    const gemini = new Fake('gemini', [ok('{"v":2}')]);
    const { chain: c, sleeps } = chain([groq, gemini]);
    const r = await c.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000 });
    expect(r).toMatchObject({ ok: true, provider: 'gemini', data: { v: 2 } });
    expect(groq.requests).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(200);
    expect(r.attempts.map((a) => a.outcome)).toEqual(['server_error', 'server_error', 'ok']);
  });

  it('honours a short Retry-After on the same provider and skips past a long one', async () => {
    const groq = new Fake('groq', [err('rate_limited', 429, 1_500), ok('{"v":3}')]);
    const { chain: c, sleeps } = chain([groq]);
    const r = await c.run(['groq'], REQ, schema, { budgetMs: 5_000 });
    expect(r).toMatchObject({ ok: true, provider: 'groq' });
    expect(sleeps).toEqual([1_500]);

    const groq2 = new Fake('groq', [err('rate_limited', 429, 60_000)]);
    const gemini = new Fake('gemini', []);
    const second = chain([groq2, gemini]);
    const r2 = await second.chain.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000 });
    expect(r2).toMatchObject({ ok: true, provider: 'gemini' });
    expect(second.sleeps).toEqual([]);
    // The long Retry-After opened groq's breaker: the next run goes straight to gemini.
    expect(second.chain.breakerState('groq')).toBe('open');
    const r3 = await second.chain.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000 });
    expect(r3.attempts[0]).toMatchObject({ provider: 'groq', outcome: 'circuit_open' });
    expect(groq2.requests).toHaveLength(1);
  });

  it('times out within the first-provider cap and still has budget for the fallback', async () => {
    const groq = new Fake('groq', [hang]);
    const gemini = new Fake('gemini', []);
    const { chain: c } = chain([groq, gemini]);
    const started = Date.now();
    const r = await c.run(['groq', 'gemini'], REQ, schema, {
      budgetMs: 2_000,
      firstProviderMaxMs: 300,
    });
    expect(r).toMatchObject({ ok: true, provider: 'gemini' });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(r.attempts[0]).toMatchObject({ outcome: 'timeout' });
  });

  it('repairs invalid output once, then moves on; all-invalid reports invalid_output', async () => {
    const groq = new Fake('groq', [ok('```json\n{"v":"x"}\n```'), ok('{"v":4}')]);
    const { chain: c } = chain([groq]);
    const r = await c.run(['groq'], REQ, schema, { budgetMs: 5_000 });
    expect(r).toMatchObject({ ok: true, data: { v: 4 } });
    const repair = must(groq.requests[1]);
    expect(repair.system).toBe(REQ.system);
    expect(repair.messages).toHaveLength(3);
    expect(must(repair.messages[2]).content).toContain('v:');

    const bad = new Fake('groq', [ok('nope'), ok('still nope')]);
    const r2 = await chain([bad]).chain.run(['groq'], REQ, schema, { budgetMs: 5_000 });
    expect(r2).toMatchObject({ ok: false, reason: 'invalid_output' });
  });

  it('never calls a provider outside the allowed set, even as a fallback', async () => {
    const groq = new Fake('groq', [err('server_error', 500), err('server_error', 500)]);
    const gemini = new Fake('gemini', []);
    const workers = new Fake('workers-ai', []);
    const r = await chain([groq, gemini, workers]).chain.run(['groq'], REQ, schema, {
      budgetMs: 5_000,
    });
    expect(r).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(gemini.requests).toHaveLength(0);
    expect(workers.requests).toHaveLength(0);
  });

  it('skips a provider whose platform budget is used up', async () => {
    const groq = new Fake('groq', []);
    const gemini = new Fake('gemini', []);
    const budget: ProviderBudget = { reserve: (p) => Promise.resolve(p !== 'groq') };
    const r = await chain([groq, gemini], budget).chain.run(['groq', 'gemini'], REQ, schema, {
      budgetMs: 5_000,
    });
    expect(r).toMatchObject({ ok: true, provider: 'gemini' });
    expect(r.attempts[0]).toMatchObject({ provider: 'groq', outcome: 'budget_exhausted' });
    expect(groq.requests).toHaveLength(0);
  });

  it('opens the breaker after consecutive failures and stops calling the provider', async () => {
    const steps = Array.from({ length: 10 }, () => err('server_error', 500));
    const groq = new Fake('groq', steps);
    const { chain: c } = chain([groq]);
    for (let i = 0; i < 3; i++) await c.run(['groq'], REQ, schema, { budgetMs: 5_000 });
    expect(c.breakerState('groq')).toBe('open');
    const callsBefore = groq.requests.length;
    const r = await c.run(['groq'], REQ, schema, { budgetMs: 5_000 });
    expect(r.attempts).toEqual([expect.objectContaining({ outcome: 'circuit_open' })]);
    expect(groq.requests.length).toBe(callsBefore);
    c.resetBreakers();
    expect(c.breakerState('groq')).toBe('closed');
  });

  it('tries the preferred model first and falls back to the default model on the same provider', async () => {
    const seen: (string | undefined)[] = [];
    const groq: LlmProvider = {
      id: 'groq',
      model: 'openai/gpt-oss-20b',
      complete: (req) => {
        seen.push(req.model);
        if (req.model === 'openai/gpt-oss-120b') {
          return Promise.reject(new ProviderError('rate_limited', 'groq', '429', 429, 60_000));
        }
        return Promise.resolve({
          text: '{"v":5}',
          model: String(req.model),
          tokensIn: 1,
          tokensOut: 1,
        });
      },
    };
    const { chain: c } = chain([groq]);
    const r = await c.run(['groq'], REQ, schema, {
      budgetMs: 5_000,
      models: { groq: ['openai/gpt-oss-120b'] },
    });
    expect(r).toMatchObject({ ok: true, provider: 'groq', model: 'openai/gpt-oss-20b' });
    expect(seen).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
    // Breakers are per model: the 120b breaker is open, the 20b one is not.
    expect(c.breakerState('groq', 'openai/gpt-oss-120b')).toBe('open');
    expect(c.breakerState('groq')).toBe('closed');
    expect(c.ladder(['groq'], { groq: ['openai/gpt-oss-120b'] }).map((l) => l.model)).toEqual([
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
    ]);
  });

  it('extracts JSON from fences and stray prose', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! {"a":2} hope that helps')).toEqual({ a: 2 });
    expect(extractJson('no json')).toBeUndefined();
  });
});

describe('Gemini thinking (functional audit: fallback timed out while the model thought)', () => {
  it('asks Gemini 3 Flash/Flash-Lite for minimal thinking on every call', async () => {
    const { calls, fetchImpl } = recorder(200, {
      candidates: [{ content: { parts: [{ text: '{"a":2}' }] }, finishReason: 'STOP' }],
    });
    const p = new GeminiProvider('AQ.test-key-0123456789', 'gemini-3.1-flash-lite', fetchImpl);
    await p.complete(REQ, signal());
    await p.complete({ ...REQ, model: 'gemini-3-flash-preview' }, signal());
    for (const c of calls) {
      expect(c.body).toMatchObject({
        generationConfig: { thinkingConfig: { thinkingLevel: 'minimal' } },
      });
    }
  });

  it('chooses the setting each model family accepts, and none for unknown models', () => {
    expect(geminiThinkingConfig('gemini-3.1-flash-lite')).toEqual({ thinkingLevel: 'minimal' });
    expect(geminiThinkingConfig('models/gemini-3-flash-preview')).toEqual({
      thinkingLevel: 'minimal',
    });
    // Pro models do not accept minimal.
    expect(geminiThinkingConfig('gemini-3.1-pro-preview')).toEqual({ thinkingLevel: 'low' });
    // Gemini 2.5 Flash/Flash-Lite: a zero budget turns thinking off (thinkingLevel is an error).
    expect(geminiThinkingConfig('gemini-2.5-flash-lite')).toEqual({ thinkingBudget: 0 });
    expect(geminiThinkingConfig('gemini-2.5-flash')).toEqual({ thinkingBudget: 0 });
    // 2.5 Pro cannot turn thinking off; older and unknown models get nothing (would be an error).
    expect(geminiThinkingConfig('gemini-2.5-pro')).toBeUndefined();
    expect(geminiThinkingConfig('gemini-2.0-flash')).toBeUndefined();
    expect(geminiThinkingConfig('m')).toBeUndefined();
  });

  it('sends no thinkingConfig for a model without one', async () => {
    const { calls, fetchImpl } = recorder(200, {
      candidates: [{ content: { parts: [{ text: '{"a":2}' }] }, finishReason: 'STOP' }],
    });
    await new GeminiProvider('AQ.test-key-0123456789', 'gemini-2.0-flash', fetchImpl).complete(
      REQ,
      signal(),
    );
    expect(JSON.stringify(must(calls[0]).body)).not.toContain('thinking');
  });
});

describe('rejected provider credentials (functional audit: a bad key was silent)', () => {
  it('does not try the same provider’s other model after a 401, and reports it once per window', async () => {
    let at = 1_000_000;
    const alerts: { key: string; details: Record<string, unknown> }[] = [];
    const groq = new Fake('groq', [err('auth_error', 401), err('auth_error', 401)]);
    const gemini = new Fake('gemini', [ok('{"v":2}'), ok('{"v":3}'), ok('{"v":4}')]);
    const { chain: c } = chain([groq, gemini], unlimited, {
      now: () => at,
      alert: (key: string, _subject: string, details: Record<string, unknown>) => {
        alerts.push({ key, details });
      },
    });
    const models = { groq: ['groq-big'] };
    const r = await c.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000, models });
    expect(r).toMatchObject({ ok: true, provider: 'gemini' });
    // One call on the preferred model only; the default model was skipped (same key).
    expect(groq.requests.map((q) => q.model)).toEqual(['groq-big']);
    expect(r.attempts.filter((a) => a.outcome === 'auth_error')).toHaveLength(1);
    expect(alerts).toEqual([
      { key: 'ai:auth:groq', details: expect.objectContaining({ status: 401 }) as unknown },
    ]);
    // Within the window: no second report. After it: reported again.
    at += 60_000;
    await c.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000 });
    expect(alerts).toHaveLength(1);
    at += 15 * 60_000;
    groq.requests.length = 0;
    const third = new Fake('groq', [err('auth_error', 403)]);
    const c2 = chain([third, gemini], unlimited, {
      now: () => at,
      alert: (key: string, _s: string, details: Record<string, unknown>) => {
        alerts.push({ key, details });
      },
    }).chain;
    await c2.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000 });
    expect(alerts.map((a) => a.key)).toEqual(['ai:auth:groq', 'ai:auth:groq']);
    // No secret material in what is reported.
    expect(JSON.stringify(alerts)).not.toMatch(/gsk_|AQ\./);
  });

  it('keeps trying the next model after errors that are not about the key', async () => {
    const groq = new Fake('groq', [err('bad_request', 400), ok('{"v":5}')]);
    const { chain: c } = chain([groq]);
    const r = await c.run(['groq'], REQ, schema, {
      budgetMs: 5_000,
      models: { groq: ['groq-big'] },
    });
    expect(r).toMatchObject({ ok: true, data: { v: 5 } });
    expect(groq.requests.map((q) => q.model)).toEqual(['groq-big', 'groq-m']);
  });
});

describe('daily token budget (Groq free tier: ~200 000 tokens/day)', () => {
  const config = {
    dailyBudgets: { groq: 1_000, gemini: 1_000, 'workers-ai': 1_000 },
    workspaceBudgetShare: 1,
    dailyTokenBudgets: { groq: 1_000 },
  };

  it('estimates a request from its text and completion cap', () => {
    expect(
      estimateTokens({
        system: 'x'.repeat(400),
        messages: [{ role: 'user', content: 'y'.repeat(400) }],
        maxTokens: 50,
      }),
    ).toBe(250);
  });

  it('counts actual prompt + completion tokens and skips the provider when a call would not fit', async () => {
    const quotas = new MemoryQuotaStore();
    const alerts: string[] = [];
    const budget = fairShareBudget(
      quotas,
      config,
      () => 0,
      (key) => alerts.push(key),
    );
    // Each scripted answer reports 10 + 5 tokens; REQ estimates 7 + 100 tokens.
    const groq = new Fake('groq', []);
    const gemini = new Fake('gemini', []);
    const { chain: c } = chain([groq, gemini], budget);
    const r = await c.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W1' });
    expect(r).toMatchObject({ ok: true, provider: 'groq' });
    expect(await quotas.peek('ai:tokens:groq', 86_400_000, 0)).toBe(15);
    // Gemini has no token budget: not counted.
    expect(await quotas.peek('ai:tokens:gemini', 86_400_000, 0)).toBe(0);

    // Near the budget: the next call (estimate 107) would pass it, so Groq is skipped.
    expect(alerts).toEqual([]);
    const big = await budget.reserve('groq', 'W1', 'main', 10);
    await (big as BudgetGrant).settle(885);
    expect(await quotas.peek('ai:tokens:groq', 86_400_000, 0)).toBe(900);
    expect(alerts).toEqual(['ai:tokens:groq:warn']);
    const r2 = await c.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W1' });
    expect(r2).toMatchObject({ ok: true, provider: 'gemini' });
    expect(r2.attempts[0]).toMatchObject({ provider: 'groq', outcome: 'budget_exhausted' });
    expect(alerts).toContain('ai:tokens:groq:exhausted');
    // The refused call took no request unit (two granted: the first run and the large call).
    expect(await quotas.peek('ai:provider:groq', 86_400_000, 0)).toBe(2);

    // Groq only: the work degrades to "unavailable" (needs a human), no provider call.
    const before = groq.requests.length;
    const r3 = await c.run(['groq'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W1' });
    expect(r3).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(groq.requests.length).toBe(before);
    // The exhaustion alert is not repeated for every refused call.
    expect(alerts.filter((a) => a === 'ai:tokens:groq:exhausted')).toHaveLength(1);
  });

  it('a new UTC day starts a new token count', async () => {
    const quotas = new MemoryQuotaStore();
    let at = 0;
    const budget = fairShareBudget(quotas, config, () => at);
    await quotas.add('ai:tokens:groq', 86_400_000, 1_000, at);
    expect(await budget.reserve('groq', 'W1', 'main', 10)).toBe(false);
    at += 86_400_000;
    expect(await budget.reserve('groq', 'W1', 'main', 10)).toBeTruthy();
  });

  it('the call budget still applies on its own', async () => {
    const quotas = new MemoryQuotaStore();
    const budget = fairShareBudget(
      quotas,
      { ...config, dailyBudgets: { ...config.dailyBudgets, groq: 1 } },
      () => 0,
    );
    expect(await budget.reserve('groq', undefined, 'main', 1)).toBeTruthy();
    expect(await budget.reserve('groq', undefined, 'main', 1)).toBe(false);
  });
});

const GROQ_TOKENS = must(DEFAULT_AI_CONFIG.dailyTokenBudgets?.groq);

describe('token fair share (review H2: one tenant drained the platform Groq tokens)', () => {
  const DAY = 86_400_000;
  const at = Date.UTC(2026, 11, 2, 6);

  it('a busy workspace runs out of its token share while other workspaces still get drafts', async () => {
    const quotas = new MemoryQuotaStore();
    const alerts: string[] = [];
    const budget = fairShareBudget(
      quotas,
      DEFAULT_AI_CONFIG,
      () => at,
      (k) => alerts.push(k),
    );
    const tokenBudget = GROQ_TOKENS;
    const share = Math.floor(tokenBudget * DEFAULT_AI_CONFIG.workspaceBudgetShare);
    let calls = 0;
    for (;;) {
      const grant = await budget.reserve('groq', 'WS_BUSY', 'main', 4_000);
      if (!grant) break;
      await (grant as BudgetGrant).settle(3_500);
      calls++;
    }
    const busyUsed = await quotas.peek('ai:tokens:groq:WS_BUSY', DAY, at);
    expect(busyUsed).toBeLessThanOrEqual(share);
    expect(busyUsed + 4_000).toBeGreaterThan(share);
    expect(calls).toBe(Math.floor((share - 4_000) / 3_500) + 1);
    // The platform total is far from used up: quiet workspaces keep drafting.
    for (const ws of ['WS_QUIET', 'WS_QUIET2', 'WS_QUIET3']) {
      expect(await budget.reserve('groq', ws, 'main', 4_000)).toBeTruthy();
    }
    expect(alerts).not.toContain('ai:tokens:groq:exhausted');
  });

  it('busy workspaces together stop at the busy pool, leaving the reserve for quiet ones', async () => {
    const quotas = new MemoryQuotaStore();
    const config = { ...DEFAULT_AI_CONFIG, workspaceBudgetShare: 1 };
    const budget = fairShareBudget(quotas, config, () => at);
    const tokenBudget = GROQ_TOKENS;
    // Four busy workspaces: each one's first call is within its light allowance, the rest
    // comes from the busy pool.
    for (let w = 0; w < 4; w++) {
      for (;;) {
        const grant = await budget.reserve('groq', `BUSY_${String(w)}`, 'main', 4_000);
        if (!grant) break;
        await (grant as BudgetGrant).settle(4_000);
      }
    }
    const busyPool = await quotas.peek('ai:tokens:groq:busy', DAY, at);
    expect(busyPool).toBeLessThanOrEqual(Math.floor(tokenBudget * (1 - RESERVE_SHARE)));
    expect(await budget.reserve('groq', 'QUIET', 'main', 1_500)).toBeTruthy();
  });

  it('widget calls stay within half the workspace share and count toward it (re-review 2)', async () => {
    const quotas = new MemoryQuotaStore();
    const budget = fairShareBudget(quotas, DEFAULT_AI_CONFIG, () => at);
    const share = Math.floor(GROQ_TOKENS * DEFAULT_AI_CONFIG.workspaceBudgetShare);
    const widgetLimit = Math.floor(share * WIDGET_TOKEN_SLICE_SHARE);
    expect(widgetLimit).toBe(22_500);
    // One AI chat answer (T3-core): the chat call (estimate ~1 450, ~1 160 real) and its
    // verification (estimate ~800, ~510 real), as measured in the chat eval cassettes.
    let answers = 0;
    for (;;) {
      const chat = await budget.reserve('groq', 'WS', 'widget', 1_450);
      if (!chat) break;
      await (chat as BudgetGrant).settle(1_160);
      const verify = await budget.reserve('groq', 'WS', 'widget', 800);
      if (!verify) break;
      await (verify as BudgetGrant).settle(510);
      answers++;
    }
    expect(answers).toBeGreaterThanOrEqual(10);
    const widgetUsed = await quotas.peek('ai:tokens:groq:WS:widget', DAY, at);
    expect(widgetUsed).toBeLessThanOrEqual(widgetLimit);
    // Widget tokens are part of the workspace's share: the tenant never exceeds its fair share.
    expect(await quotas.peek('ai:tokens:groq:WS', DAY, at)).toBe(widgetUsed);
    let mainCalls = 0;
    while (await budget.reserve('groq', 'WS', 'main', 2_000)) mainCalls++;
    expect(mainCalls).toBeGreaterThan(0);
    expect(await quotas.peek('ai:tokens:groq:WS', DAY, at)).toBeLessThanOrEqual(share);
  });

  it('a counter that throws midway gives back what the call had taken (re-review 2)', async () => {
    const quotas = new MemoryQuotaStore();
    const flaky = Object.create(quotas) as MemoryQuotaStore;
    flaky.take = (key, windowMs, n, limit, now) =>
      key === 'ai:tokens:groq:W'
        ? Promise.reject(new Error('mongo blip'))
        : quotas.take(key, windowMs, n, limit, now);
    const budget = fairShareBudget(flaky, DEFAULT_AI_CONFIG, () => at);
    await expect(budget.reserve('groq', 'W', 'main', 2_000)).rejects.toThrow('mongo blip');
    expect(await quotas.peek('ai:tokens:groq', DAY, at)).toBe(0);
    expect(await quotas.peek('ai:provider:groq', DAY, at)).toBe(0);
    expect(await quotas.peek('ai:provider:groq:W', DAY, at)).toBe(0);
  });

  it('a settle write that fails midway leaves every counter at the estimate (re-review 3)', async () => {
    const quotas = new MemoryQuotaStore();
    const budget = fairShareBudget(quotas, DEFAULT_AI_CONFIG, () => at);
    const grant = (await budget.reserve('groq', 'W', 'widget', 1_000)) as BudgetGrant;
    const add = quotas.add.bind(quotas);
    let n = 0;
    quotas.add = (...args) => (n++ === 1 ? Promise.reject(new Error('blip')) : add(...args));
    await expect(grant.settle(3_000)).rejects.toThrow('blip');
    for (const key of ['ai:tokens:groq', 'ai:tokens:groq:W', 'ai:tokens:groq:W:widget']) {
      expect(await quotas.peek(key, DAY, at)).toBe(1_000);
    }
  });

  it('a refused reservation gives back every request and token unit it took', async () => {
    const quotas = new MemoryQuotaStore();
    const config = {
      ...DEFAULT_AI_CONFIG,
      dailyTokenBudgets: { groq: 10_000 },
      workspaceBudgetShare: 0.25,
    };
    const budget = fairShareBudget(quotas, config, () => at);
    expect(await budget.reserve('groq', 'W', 'main', 2_000)).toBeTruthy();
    expect(await budget.reserve('groq', 'W', 'main', 1_000)).toBe(false); // share 2 500
    expect(await quotas.peek('ai:tokens:groq', DAY, at)).toBe(2_000);
    expect(await quotas.peek('ai:tokens:groq:W', DAY, at)).toBe(2_000);
    expect(await quotas.peek('ai:provider:groq', DAY, at)).toBe(1);
    expect(await quotas.peek('ai:provider:groq:W', DAY, at)).toBe(1);
  });

  it('settles the estimate to the real cost, up or down, on every counter it took', async () => {
    const quotas = new MemoryQuotaStore();
    const budget = fairShareBudget(quotas, DEFAULT_AI_CONFIG, () => at);
    const g = (await budget.reserve('groq', 'W', 'main', 1_000)) as BudgetGrant;
    expect(await quotas.peek('ai:tokens:groq', DAY, at)).toBe(1_000);
    await g.settle(400);
    expect(await quotas.peek('ai:tokens:groq', DAY, at)).toBe(400);
    expect(await quotas.peek('ai:tokens:groq:W', DAY, at)).toBe(400);
    await g.settle(5_000); // settles once
    expect(await quotas.peek('ai:tokens:groq', DAY, at)).toBe(400);
    const h = (await budget.reserve('groq', 'W', 'main', 100)) as BudgetGrant;
    await h.settle(700);
    expect(await quotas.peek('ai:tokens:groq', DAY, at)).toBe(1_100);
    expect(await quotas.peek('ai:tokens:groq:W', DAY, at)).toBe(1_100);
  });
});

describe('what a call costs the token budget (review M1)', () => {
  const DAY = 86_400_000;
  const noUsage: Step = () =>
    Promise.resolve({ text: '{"v":1}', model: 'm', tokensIn: 0, tokensOut: 0 });
  const tokens = (quotas: MemoryQuotaStore) => quotas.peek('ai:tokens:groq', DAY, 0);
  const setup = (steps: Step[]) => {
    const quotas = new MemoryQuotaStore();
    const budget = fairShareBudget(quotas, DEFAULT_AI_CONFIG, () => 0);
    const groq = new Fake('groq', steps);
    return { quotas, groq, run: chain([groq], budget).chain };
  };
  // REQ: 'SYSTEM PROMPT' + 'USER PROMPT' (24 chars, 7 tokens) + maxTokens 100.
  const estimate = estimateTokens(REQ);
  const prompt = estimate - REQ.maxTokens;

  it('a response without usage is charged its estimate', async () => {
    const { quotas, run } = setup([noUsage]);
    expect(
      await run.run(['groq'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W' }),
    ).toMatchObject({ ok: true });
    expect(await tokens(quotas)).toBe(estimate);
  });

  it.each([
    ['a timeout', err('timeout', null)],
    ['a 5xx', err('server_error', 503)],
    ['a 429', err('rate_limited', 429, 60_000)],
    ['a dropped connection', err('network_error', null)],
  ])('%s is charged at least the prompt', async (_label, step) => {
    // Transient errors are retried once on the same model: both attempts fail.
    const { quotas, groq, run } = setup([step, step]);
    const r = await run.run(['groq'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W' });
    expect(r.ok).toBe(false);
    expect(groq.requests.length).toBeGreaterThan(0);
    expect(await tokens(quotas)).toBe(prompt * groq.requests.length);
    expect(await quotas.peek('ai:tokens:groq:W', DAY, 0)).toBe(prompt * groq.requests.length);
  });

  it.each([
    ['a rejected key', err('auth_error', 401)],
    ['a refused request', err('bad_request', 400)],
  ])('%s costs nothing', async (_label, step) => {
    const { quotas, run } = setup([step, step]);
    await run.run(['groq'], REQ, schema, {
      budgetMs: 5_000,
      workspaceId: 'W',
      models: { groq: ['only'] },
    });
    expect(await tokens(quotas)).toBe(0);
  });

  it('a call refused by an open circuit costs nothing (settled to 0)', async () => {
    const { quotas, groq, run } = setup([noUsage]);
    const spy = vi
      .spyOn(CircuitBreaker.prototype, 'run')
      .mockRejectedValueOnce(new CircuitOpenError('groq', Date.now() + 60_000));
    try {
      const r = await run.run(['groq'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W' });
      expect(r.ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(groq.requests).toHaveLength(0);
    expect(await tokens(quotas)).toBe(0);
    expect(await quotas.peek('ai:tokens:groq:W', DAY, 0)).toBe(0);
  });

  it('900 calls without usage are charged, so the budget still stops them', async () => {
    const quotas = new MemoryQuotaStore();
    const budget = fairShareBudget(quotas, DEFAULT_AI_CONFIG, () => 0);
    let allowed = 0;
    for (let i = 0; i < 2_000; i++) {
      const g = await budget.reserve('groq', `WS_${String(i % 50)}`, 'main', 4_000);
      if (!g) break;
      await (g as BudgetGrant).settle(4_000);
      allowed++;
    }
    expect(allowed).toBeLessThan(GROQ_TOKENS / 4_000 + 1);
    expect(await tokens(quotas)).toBeLessThanOrEqual(GROQ_TOKENS);
  });
});
