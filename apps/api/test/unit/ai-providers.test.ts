import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { fairShareBudget } from '../../src/modules/ai/compose.js';
import {
  GeminiProvider,
  geminiThinkingConfig,
  GroqProvider,
  WorkersAiProvider,
} from '../../src/modules/ai/providers/adapters.js';
import {
  estimateTokens,
  extractJson,
  ProviderChain,
  type ProviderBudget,
} from '../../src/modules/ai/providers/chain.js';
import { parseRetryAfter } from '../../src/modules/ai/providers/http.js';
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
    await budget.spend?.('groq', 900);
    expect(alerts).toEqual(['ai:tokens:groq:warn']);
    const r2 = await c.run(['groq', 'gemini'], REQ, schema, { budgetMs: 5_000, workspaceId: 'W1' });
    expect(r2).toMatchObject({ ok: true, provider: 'gemini' });
    expect(r2.attempts[0]).toMatchObject({ provider: 'groq', outcome: 'budget_exhausted' });
    expect(alerts).toContain('ai:tokens:groq:exhausted');
    // The refused call took no request unit.
    expect(await quotas.peek('ai:provider:groq', 86_400_000, 0)).toBe(1);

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
    expect(await budget.reserve('groq', 'W1', 'main', 10)).toBe(true);
  });

  it('the call budget still applies on its own', async () => {
    const quotas = new MemoryQuotaStore();
    const budget = fairShareBudget(
      quotas,
      { ...config, dailyBudgets: { ...config.dailyBudgets, groq: 1 } },
      () => 0,
    );
    expect(await budget.reserve('groq', undefined, 'main', 1)).toBe(true);
    expect(await budget.reserve('groq', undefined, 'main', 1)).toBe(false);
  });
});
