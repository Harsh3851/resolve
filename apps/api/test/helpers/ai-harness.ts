import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AiProvider } from '@resolve/shared';
import { sql } from 'kysely';
import request from 'supertest';
import { SafeHttpClient, type ResolvedAddress } from '../../src/infra/http/safe-http-client.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import type { AiComposeOptions } from '../../src/modules/ai/compose.js';
import {
  ProviderError,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
} from '../../src/modules/ai/providers/types.js';
import { API, bearer, type Stores, type TestUser } from './api-harness.js';
import { HashEmbeddings } from './kb-harness.js';
import { startTicketingInstance, type TicketingInstance } from './ticketing.js';

/*
 * Phase 5 test helpers: scripted LLM providers that record every request, an instance wired
 * with them (hash embeddings for the KB, a SafeHttpClient whose resolver tests control), a fake
 * tenant endpoint on 127.0.0.2 and a job settler that includes the AI and KB job types.
 */

export type Responder = (req: LlmRequest, signal: AbortSignal) => Promise<LlmResult> | LlmResult;

export const result = (text: string, tokens = { in: 120, out: 40 }): LlmResult => ({
  text,
  model: 'scripted',
  tokensIn: tokens.in,
  tokensOut: tokens.out,
});

export function triageJson(o: Partial<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    category: 'billing',
    priority: 'high',
    sentiment: 'negative',
    language: 'en',
    summary: 'Customer reports a double charge on the last invoice.',
    confidence: { category: 0.9, priority: 0.85, sentiment: 0.9, language: 0.99 },
    ...o,
  });
}

/** Number of the prompt's first source block containing `needle` (1 when none does). */
export function sourceWith(req: LlmRequest | null, needle: string): number {
  const prompt = req?.messages[0]?.content ?? '';
  for (const m of prompt.matchAll(/<<<SOURCE (\d+) id=\w+>>>\n([\s\S]*?)\n<<<END_SOURCE/g)) {
    if ((m[2] ?? '').toLowerCase().includes(needle.toLowerCase())) return Number(m[1]);
  }
  return 1;
}

/**
 * A draft answer in the draft-v3 sentence format (each sentence with the source that supports
 * it, found in the prompt). Passing `reply` switches to the free-text fallback format.
 */
export function draftJson(
  o: Partial<Record<string, unknown>> = {},
  req: LlmRequest | null = null,
): string {
  const base =
    o['reply'] !== undefined
      ? {}
      : {
          sentences: [
            { text: 'Hi [NAME_1], thanks for reaching out.', sources: [] },
            {
              text: 'Annual plans can be refunded in full within 14 days of the first payment.',
              sources: [sourceWith(req, '14 days')],
            },
            {
              text: 'Card refunds take 5 to 10 business days to appear on your statement.',
              sources: [sourceWith(req, 'business days')],
            },
          ],
        };
  return JSON.stringify({
    ...base,
    needsHuman: false,
    confidence: 0.82,
    toolCalls: [],
    ...o,
  });
}

export const isTriage = (req: LlmRequest) => req.system.includes('triage classifier');
export const isDraft = (req: LlmRequest) => req.system.includes('You draft replies');
export const isJudge = (req: LlmRequest) => req.system.includes('strict fact checker');
export const isChat = (req: LlmRequest) =>
  req.system.includes("company's support chat using ONLY its help articles");

/**
 * An AI-first chat answer (chat-v2): one sentence per entry, each citing the prompt's source that
 * contains its `needle` (or the explicit source numbers).
 */
export function chatJson(
  o: Partial<Record<string, unknown>> = {},
  req: LlmRequest | null = null,
  sentences: { text: string; needle?: string; sources?: number[] }[] = [
    {
      text: 'Annual plans can be refunded in full within 14 days of the first payment.',
      needle: '14 days',
    },
  ],
): string {
  return JSON.stringify({
    sentences: sentences.map((s) => ({
      text: s.text,
      sources: s.sources ?? [sourceWith(req, s.needle ?? s.text)],
    })),
    needsHuman: false,
    humanRequested: false,
    needsAccountData: false,
    topic: null,
    sentiment: 0.1,
    confidence: 0.9,
    intent: 'refund window for an annual plan',
    ...o,
  });
}

/** Judge answer marking every pair of the request with the given verdicts (default supported). */
export function judgeAll(req: LlmRequest, verdicts: string[] = []): LlmResult {
  const n = (req.messages[0]?.content.match(/^PAIR \d+$/gm) ?? []).length;
  return result(
    JSON.stringify({
      verdicts: Array.from({ length: n }, (_v, i) => ({
        id: i + 1,
        verdict: verdicts[i] ?? 'supported',
      })),
    }),
  );
}

/** A provider whose answers are scripted per call; every request is recorded. */
export class ScriptedProvider implements LlmProvider {
  readonly requests: LlmRequest[] = [];
  /** Entailment judge requests, kept apart so draft/triage scripts and counts are unaffected. */
  readonly judgeRequests: LlmRequest[] = [];
  /** Judge answer (default: no verdicts, so the lexical checks decide). */
  judge: Responder = () => result('{"verdicts":[]}');
  readonly script: Responder[] = [];
  fallback: Responder = (req) => result(isDraft(req) ? draftJson({}, req) : triageJson());

  constructor(
    readonly id: AiProvider,
    readonly model = `${id}-test-model`,
  ) {}

  /** Queue one-shot answers (consumed in order before the fallback). */
  then(...responders: Responder[]): this {
    this.script.push(...responders);
    return this;
  }

  complete(req: LlmRequest, signal: AbortSignal): Promise<LlmResult> {
    if (isJudge(req)) {
      this.judgeRequests.push(req);
      return Promise.resolve(this.judge(req, signal));
    }
    this.requests.push(req);
    const next = this.script.shift() ?? this.fallback;
    return Promise.resolve(next(req, signal));
  }

  calls(kind?: 'triage' | 'draft' | 'chat'): number {
    if (!kind) return this.requests.length;
    return this.requests.filter(kind === 'triage' ? isTriage : kind === 'chat' ? isChat : isDraft)
      .length;
  }

  reset(): void {
    this.requests.length = 0;
    this.judgeRequests.length = 0;
    this.judge = () => result('{"verdicts":[]}');
    this.script.length = 0;
    this.fallback = (req) => result(isDraft(req) ? draftJson({}, req) : triageJson());
  }
}

export const fail =
  (kind: ProviderError['kind'], status: number | null = null, retryAfterMs?: number): Responder =>
  (_req) => {
    throw new ProviderError(kind, 'groq', `scripted ${kind}`, status, retryAfterMs);
  };

/** Never answers; the chain's timeout aborts it. */
export const hang: Responder = (_req, signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new ProviderError('timeout', 'groq', 'scripted timeout'));
    });
  });

/** Answers with raw text (e.g. malformed JSON). */
export const say =
  (text: string): Responder =>
  () =>
    result(text);

export const TEST_KEY = { kid: 't1', key: Buffer.alloc(32, 7) };
/** Fake tenant endpoints listen here; only this loopback address is exempt from the SSRF block. */
export const ENDPOINT_IP = '127.0.0.2';

/** Hostname -> addresses map the SafeHttpClient resolves through (tests rewrite it). */
export const dns = new Map<string, string[]>();

export function testHttpClient(): SafeHttpClient {
  return new SafeHttpClient({
    allowHttp: true,
    defaultTimeoutMs: 2_000,
    testOnlyAllowedAddresses: [ENDPOINT_IP],
    resolver: (host) => {
      const list = dns.get(host);
      if (!list) return Promise.reject(new Error(`ENOTFOUND ${host}`));
      return Promise.resolve(
        list.map((address): ResolvedAddress => ({
          address,
          family: address.includes(':') ? 6 : 4,
        })),
      );
    },
  });
}

export interface AiInstance extends TicketingInstance {
  groq: ScriptedProvider;
  gemini: ScriptedProvider;
}

export function startAiInstance(
  stores: Stores,
  opts: {
    providers?: LlmProvider[];
    ai?: Partial<AiComposeOptions>;
    /** Other instance options (widget limits, trust proxy, ticketing hooks). */
    instance?: Omit<NonNullable<Parameters<typeof startTicketingInstance>[1]>, 'kb' | 'ai'>;
  } = {},
): AiInstance {
  const groq = new ScriptedProvider('groq');
  const gemini = new ScriptedProvider('gemini');
  const inst = startTicketingInstance(stores, {
    ...opts.instance,
    kb: { embeddings: new HashEmbeddings(), minScore: 0.35 },
    ai: {
      providers: opts.providers ?? [groq, gemini],
      encryptionKeys: [TEST_KEY],
      http: testHttpClient(),
      chain: { sleep: () => Promise.resolve(), maxRetryWaitMs: 2_000 },
      // The scripted primary stands in for the vetted production models (a fallback is not vetted).
      chatVettedModels: { chat: ['groq:groq-test-model'], verify: ['groq:groq-test-model'] },
      ...opts.ai,
    },
  });
  return { ...inst, groq, gemini };
}

const AI_JOB_TYPES = [
  'ai.chat.answer',
  'ai.chat.watchdog',
  'ai.chat.idle',
  'ai.chat.sweep',
  'ai.triage',
  'ai.draft',
  'ai.action.execute',
  'kb.ingest',
  'mail.send',
  'audit.record',
  'sla.check',
];

/** Waits until no AI/KB/mail/audit job is due or running (manual clock: future runs wait). */
export async function settleAi(inst: TicketingInstance, timeoutMs = 30_000): Promise<void> {
  const { queue, runner } = inst.api.ticketing;
  const started = Date.now();
  for (;;) {
    await runner.idle();
    const busy = await runAsSystem('test: settle ai jobs', () =>
      queue.model.countDocuments({
        type: op({ $in: AI_JOB_TYPES }),
        $or: [{ status: 'queued', runAt: op({ $lte: inst.clock.now() }) }, { status: 'running' }],
      }),
    );
    if (busy === 0) {
      await runner.idle();
      return;
    }
    if (Date.now() - started > timeoutMs)
      throw new Error(`AI jobs did not settle (${String(busy)})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export async function enableAi(
  inst: TicketingInstance,
  owner: TestUser,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const res = await request(inst.app)
    .patch(`${API}/workspaces/${owner.workspaceId}/ai/settings`)
    .set(bearer(owner.accessToken))
    .send({ enabled: true, consentVersion: '2026-11-30', ...extra });
  if (res.status !== 200) throw new Error(`enable AI: ${String(res.status)} ${res.text}`);
}

export async function setDailyQuota(stores: Stores, workspaceId: string, quota: number) {
  await runAsSystem('test: ai quota', () =>
    sql`UPDATE workspaces SET ai_daily_quota = ${quota} WHERE id = ${workspaceId}`.execute(
      stores.db,
    ),
  );
}

/** Switches AI on in the table directly, bypassing the consent flow (tests of the guard). */
export async function forceAiEnabledWithoutConsent(stores: Stores, workspaceId: string) {
  await runAsSystem('test: ai without consent', () =>
    sql`UPDATE ai_settings SET ai_enabled = 1, consent_at = NULL, consent_by = NULL WHERE workspace_id = ${workspaceId}`.execute(
      stores.db,
    ),
  );
}

export async function resetAiTables(stores: Stores): Promise<void> {
  await runAsSystem('test: reset ai tables', async () => {
    for (const t of ['usage_counters', 'tool_configs', 'ai_settings']) {
      await sql`DELETE FROM ${sql.table(t)}`.execute(stores.db);
    }
  });
}

export interface FakeEndpoint {
  server: Server;
  port: number;
  requests: { headers: IncomingMessage['headers']; body: string; url: string }[];
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void;
  close(): Promise<void>;
}

/** An HTTP endpoint on 127.0.0.2 standing in for a tenant's order-status service. */
export async function startEndpoint(): Promise<FakeEndpoint> {
  const ep: FakeEndpoint = {
    server: createServer(),
    port: 0,
    requests: [],
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ orderId: 'A-10023', status: 'shipped', carrier: 'DHL' }));
    },
    close: () =>
      new Promise((resolve) => {
        ep.server.closeAllConnections();
        ep.server.close(() => {
          resolve();
        });
      }),
  };
  ep.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      ep.requests.push({ headers: req.headers, body, url: req.url ?? '' });
      ep.handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => {
    ep.server.listen(0, ENDPOINT_IP, () => {
      resolve();
    });
  });
  ep.port = (ep.server.address() as AddressInfo).port;
  return ep;
}
