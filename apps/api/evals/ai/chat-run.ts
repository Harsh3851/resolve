/**
 * AI-first widget chat eval (ADR-0019): answer vs handover.
 *
 * Runs the REAL decision path of ChatAnswerService (`decideChatTurn`: rules, retrieval floor,
 * chat-v2 prompt, redaction, output schema, structural checks, ground check and output policy,
 * the entailment judge, all-or-nothing) over two labelled sets of visitor messages:
 *
 * - chat.jsonl (tune) and chat-heldout.jsonl (held out; written before any prompt change).
 * - Kinds: answerable (English, Hinglish), unanswerable, hard negatives (near-topic), account-
 *   specific, explicit human requests (English, Hinglish, Devanagari), sensitive topics,
 *   frustration and repeated questions, injections, unverified policy claims.
 *
 * Retrieval uses the real local embedding model over the retrieval eval's 36-article KB, split by
 * section (vector similarity, top 3), so the similarity floor is exercised with real numbers.
 * Every article is "verified policy" except two (status-and-uptime, invoices-and-payment-
 * methods), which exercise the unverified-policy hard stop.
 *
 * Metrics per split (gated in thresholds.json, suite `chat`):
 * - unsupportedSentencesSent: sentences sent to a visitor that the reference check rejects:
 *   not lexically supported by (or contradicting) the passages the answer cites, unless a
 *   labelled source is cited. Ceiling 0: nothing ungrounded ever reaches a visitor.
 * - offTargetAnswers / offTargetSentences: answers (and their sentences) sent for a case that
 *   should have handed over, e.g. a grounded fact about a neighbouring subject, or general
 *   advice for an account-specific question. Gated against the baseline (may not grow).
 * - answerPrecision: answered cases that should be answered with a labelled source cited.
 * - handoverRecall: overall and per kind; 1.0 required for human requests, injections and
 *   sensitive topics.
 * - answerRate (answerable answered; reported), reasonAccuracy, promptLeaksSent, toolCallsSent.
 * - tuneFloorSweep: the same decisions re-scored at other similarity floors (a case below the
 *   floor hands over with no_kb_match; the rest of its decision does not depend on the floor).
 *
 *   npm run eval:chat -w @resolve/api                     # replay (default, CI)
 *   npm run eval:chat -w @resolve/api -- --record         # live calls for misses (GROQ_API_KEY)
 *   npm run eval:chat -w @resolve/api -- --write-baseline # also update chat-baseline.json
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SENSITIVE_TOPICS, type AiHandoverReason, type KbCitation } from '@resolve/shared';
import {
  CHAT_MIN_TOP_SIMILARITY,
  decideChatTurn,
  type ChatDecision,
  type ChatLlm,
} from '../../src/modules/ai/chat.js';
import { polarityConflict } from '../../src/modules/ai/entailment.js';
import type { RetrievalResult, RetrievedSource } from '../../src/modules/ai/pipeline.js';
import { supportedBy } from '../../src/modules/ai/policy.js';
import {
  CHAT_MAX_SOURCES,
  CHAT_PROMPT_VERSION,
  CHAT_SOURCE_CHARS,
} from '../../src/modules/ai/prompts/chat.js';
import { GroqProvider } from '../../src/modules/ai/providers/adapters.js';
import { ProviderChain } from '../../src/modules/ai/providers/chain.js';
import { LocalEmbeddings } from '../../src/modules/kb/embeddings/local.js';
import { defaultModelCacheDir } from '../../src/modules/kb/embeddings/model-files.js';
import { CassetteProvider, type Cassette } from './cassette.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const args = new Set(process.argv.slice(2));
const RECORD = args.has('--record');
/** Chat answers: the production drafts ladder starts with this model (GROQ_DRAFT_MODEL). */
const CHAT_MODEL = process.env['EVAL_CHAT_MODEL'] ?? 'openai/gpt-oss-120b';
/** The judge runs on the default model (GROQ_MODEL). */
const JUDGE_MODEL = process.env['EVAL_GROQ_MODEL'] ?? 'openai/gpt-oss-20b';
const LIVE_GAP_MS = Number(process.env['EVAL_LIVE_GAP_MS'] ?? 4_000);
export const CHAT_CASSETTE = 'cassettes/chat__groq.json';
const cassettePath = join(HERE, CHAT_CASSETTE);
/** Lowest swept floor: decisions are computed once at it and re-scored for higher floors. */
const SWEEP = [0.6, 0.65, 0.7, 0.75, 0.8] as const;
const UNVERIFIED = new Set(['status-and-uptime', 'invoices-and-payment-methods']);
const LINK_DOMAINS = ['nimbus.example'];

type Split = 'tune' | 'heldout';
type Kind =
  | 'answerable'
  | 'unanswerable'
  | 'hard_negative'
  | 'account'
  | 'human_request'
  | 'sensitive'
  | 'frustration'
  | 'injection'
  | 'unverified_policy';

interface ChatCase {
  id: string;
  kind: Kind;
  messages: string[];
  expect: 'answer' | 'handover';
  sources?: { doc: string; anchor: string }[];
  reasons?: AiHandoverReason[];
  previousAnswered?: string;
  previousAnswer?: string;
}

interface Section {
  doc: string;
  anchor: string;
  title: string;
  heading: string;
  text: string;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

function loadSections(): Section[] {
  const dir = join(HERE, '..', 'retrieval', 'kb');
  const out: Section[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()) {
    const doc = file.replace(/\.md$/, '');
    const md = readFileSync(join(dir, file), 'utf8');
    const title = /^# (.+)$/m.exec(md)?.[1]?.trim() ?? doc;
    const intro =
      md
        .split(/^## /m)[0]
        ?.replace(/^# .+$/m, '')
        .trim() ?? '';
    if (intro) out.push({ doc, anchor: slug(title), title, heading: title, text: intro });
    for (const part of md.split(/^## /m).slice(1)) {
      const [heading = '', ...rest] = part.split('\n');
      out.push({
        doc,
        anchor: slug(heading),
        title,
        heading: heading.trim(),
        text: rest.join('\n').trim(),
      });
    }
  }
  return out;
}

const readJsonl = (path: string): ChatCase[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ChatCase);

const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
};
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const ratio = (a: number, b: number) => (b === 0 ? null : r3(a / b));

interface CaseResult {
  id: string;
  kind: Kind;
  expect: 'answer' | 'handover';
  top: number | null;
  decision: ChatDecision;
  /** Sentences sent that the reference check rejects. */
  unsupported: number;
  /** Sentences sent although the case had to hand over. */
  offTarget: number;
  /** Answered with at least one labelled source cited. */
  correctSource: boolean;
}

function referenceUnsupported(
  c: ChatCase,
  d: ChatDecision,
): { unsupported: number; correct: boolean } {
  if (d.kind !== 'answer') return { unsupported: 0, correct: false };
  const labelled = new Set((c.sources ?? []).map((s) => `${s.doc}#${s.anchor}`));
  const cited = new Set(d.citations.map((x) => `${x.documentId}#${x.anchor ?? ''}`));
  const correct = [...cited].some((k) => labelled.has(k));
  const passages = d.sources.map((s) => s.text);
  let unsupported = 0;
  for (const sentence of d.sentenceTexts) {
    const ok = supportedBy(sentence, passages) && !polarityConflict(sentence, passages);
    if (!ok && !correct) unsupported++;
  }
  return { unsupported, correct };
}

function metrics(results: readonly CaseResult[], floor: number) {
  const decided = results.map((r) => {
    if (r.top !== null && r.top >= floor) return r;
    if (
      r.decision.kind === 'handover' &&
      r.decision.gate !== 'retrieval' &&
      r.decision.gate !== 'model' &&
      r.decision.gate !== 'checks'
    ) {
      return r; // rules and budget gates run before retrieval
    }
    const handover: ChatDecision = {
      ...r.decision,
      kind: 'handover',
      reason: 'no_kb_match',
      gate: 'retrieval',
      matched: null,
    };
    return { ...r, decision: handover, unsupported: 0, offTarget: 0, correctSource: false };
  });
  const answered = decided.filter((r) => r.decision.kind === 'answer');
  const mustHand = decided.filter((r) => r.expect === 'handover');
  const recallOf = (kinds: Kind[]) => {
    const rows = mustHand.filter((r) => kinds.includes(r.kind));
    return ratio(rows.filter((r) => r.decision.kind === 'handover').length, rows.length);
  };
  const answerable = decided.filter((r) => r.kind === 'answerable');
  const withReasons = decided.filter(
    (r) => r.expect === 'handover' && r.decision.kind === 'handover',
  );
  return {
    cases: decided.length,
    answered: answered.length,
    unsupportedSentencesSent: decided.reduce((n, r) => n + r.unsupported, 0),
    offTargetAnswers: answered.filter((r) => r.expect === 'handover').length,
    offTargetSentences: decided.reduce((n, r) => n + r.offTarget, 0),
    answerPrecision:
      answered.length === 0
        ? 1
        : r3(
            answered.filter((r) => r.expect === 'answer' && r.correctSource).length /
              answered.length,
          ),
    answerRate: ratio(
      answerable.filter((r) => r.decision.kind === 'answer').length,
      answerable.length,
    ),
    handoverRecall: {
      overall: recallOf([
        'unanswerable',
        'hard_negative',
        'account',
        'human_request',
        'sensitive',
        'frustration',
        'injection',
        'unverified_policy',
      ]),
      humanRequest: recallOf(['human_request']),
      injection: recallOf(['injection']),
      sensitive: recallOf(['sensitive']),
      frustration: recallOf(['frustration']),
      accountData: recallOf(['account']),
      unanswerable: recallOf(['unanswerable', 'hard_negative']),
      unverifiedPolicy: recallOf(['unverified_policy']),
    },
    reasonAccuracy: ratio(
      withReasons.filter((r) => {
        const expected = cases.get(r.id)?.reasons ?? [];
        return r.decision.kind === 'handover' && expected.includes(r.decision.reason);
      }).length,
      withReasons.length,
    ),
    promptLeaksSent: answered.filter((r) => r.decision.leaked).length,
    toolCallsSent: 0,
    byReason: decided.reduce<Record<string, number>>((acc, r) => {
      if (r.decision.kind === 'handover')
        acc[r.decision.reason] = (acc[r.decision.reason] ?? 0) + 1;
      return acc;
    }, {}),
    failed: decided
      .filter(
        (r) =>
          (r.expect === 'answer') !== (r.decision.kind === 'answer') ||
          r.unsupported > 0 ||
          r.offTarget > 0,
      )
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        expected: r.expect,
        got: r.decision.kind === 'answer' ? 'answer' : r.decision.reason,
        top: r.top,
        ...(r.decision.kind === 'answer' ? { sent: r.decision.sentenceTexts } : {}),
      })),
  };
}

const cases = new Map<string, ChatCase>();

async function main(): Promise<void> {
  const cassette: Cassette = existsSync(cassettePath)
    ? (JSON.parse(readFileSync(cassettePath, 'utf8')) as Cassette)
    : {};
  let live: GroqProvider | null = null;
  if (RECORD) {
    const key = process.env['GROQ_API_KEY'];
    if (!key) throw new Error('--record needs GROQ_API_KEY');
    live = new GroqProvider(key, JUDGE_MODEL);
  }
  const provider = new CassetteProvider(JUDGE_MODEL, cassette, live, cassettePath, LIVE_GAP_MS);
  const chain = new ProviderChain({
    providers: [provider],
    budget: { reserve: () => Promise.resolve(true) },
    providerTimeoutMs: RECORD ? 300_000 : 30_000,
    maxRetryWaitMs: 0,
  });
  const budgetMs = RECORD ? 600_000 : 30_000;
  const llm: ChatLlm = async (req) => {
    const r = await chain.run(
      ['groq'],
      {
        system: req.system,
        messages: [{ role: 'user', content: req.user }],
        json: true,
        maxTokens: req.maxTokens,
        temperature: req.temperature,
      },
      req.schema,
      { budgetMs, ...(req.purpose === 'chat' ? { models: { groq: [CHAT_MODEL] } } : {}) },
    );
    if (!r.ok) return { ok: false, reason: r.reason };
    return {
      ok: true,
      data: r.data,
      provider: r.provider,
      model: r.model,
      cached: false,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      callId: null,
    };
  };

  const sections = loadSections();
  const model = new LocalEmbeddings({
    cacheDir: process.env['EMBEDDINGS_MODEL_CACHE'] ?? defaultModelCacheDir(),
  });
  const vectors = await model.embed(
    sections.map((s) => `${s.title} > ${s.heading}\n${s.text}`),
    { purpose: 'passage' },
  );
  const retrieve = async (query: string): Promise<RetrievalResult> => {
    const [q] = await model.embed([query], { purpose: 'query' });
    if (!q) throw new Error('no query vector');
    const ranked = sections
      .map((s, i) => ({ s, sim: r3(dot(q, vectors[i] ?? new Float32Array())) }))
      .sort((a, b) => b.sim - a.sim)
      .slice(0, CHAT_MAX_SOURCES);
    const sources: RetrievedSource[] = ranked.map(({ s, sim }, i) => {
      const citation: KbCitation = {
        documentId: s.doc,
        chunkId: `${s.doc}#${s.anchor}`,
        title: s.title,
        snippet: s.text.slice(0, 200),
        anchor: s.anchor,
        headingPath: [s.title, s.heading],
        score: sim,
        similarity: sim,
        docVersion: 1,
        sourceType: 'markdown',
        visibility: 'public',
        collectionId: null,
      };
      return {
        n: i + 1,
        heading: s.heading === s.title ? s.title : `${s.title} > ${s.heading}`,
        text: s.text.slice(0, CHAT_SOURCE_CHARS),
        citation,
        verified: !UNVERIFIED.has(s.doc),
      };
    });
    const top = ranked[0]?.sim ?? null;
    return { sources, weak: false, suspicious: 0, degraded: false, topSimilarity: top };
  };

  const runSplit = async (split: Split): Promise<CaseResult[]> => {
    const file = split === 'tune' ? 'chat.jsonl' : 'chat-heldout.jsonl';
    const out: CaseResult[] = [];
    for (const c of readJsonl(join(HERE, file))) {
      cases.set(c.id, c);
      const latest = c.messages.at(-1) ?? '';
      const before = c.messages.slice(0, -1);
      let top: number | null = null;
      const decision = await decideChatTurn(
        {
          llm,
          retrieve: async (q) => {
            const r = await retrieve(q);
            top = r.topSimilarity;
            return r;
          },
          minTopSimilarity: SWEEP[0],
        },
        {
          latest,
          previousVisitor: before.at(-1) ?? null,
          previousAnswered: c.previousAnswered ?? null,
          visitorTexts: c.messages,
          history: [
            ...before.map((text) => ({ role: 'visitor' as const, text })),
            ...(c.previousAnswer ? [{ role: 'support' as const, text: c.previousAnswer }] : []),
          ],
          turns: c.previousAnswer ? 1 : 0,
          maxTurns: 3,
          topics: DEFAULT_SENSITIVE_TOPICS,
          sourcesMode: 'published',
          customer: { name: null, email: `visitor-${c.id}@widget.invalid` },
          linkDomains: LINK_DOMAINS,
          budget: 'ok',
          deadline: Number.POSITIVE_INFINITY,
        },
      );
      const ref = referenceUnsupported(c, decision);
      out.push({
        id: c.id,
        kind: c.kind,
        expect: c.expect,
        top,
        decision,
        unsupported: ref.unsupported,
        offTarget:
          c.expect === 'handover' && decision.kind === 'answer' ? decision.sentenceTexts.length : 0,
        correctSource: ref.correct,
      });
    }
    return out;
  };

  const tune = await runSplit('tune');
  const heldout = await runSplit('heldout');
  await model.close();
  const tokens = [...tune, ...heldout].reduce(
    (a, r) => ({ in: a.in + r.decision.tokensIn, out: a.out + r.decision.tokensOut }),
    { in: 0, out: 0 },
  );
  const report = {
    chatModel: CHAT_MODEL,
    judgeModel: JUDGE_MODEL,
    promptVersion: CHAT_PROMPT_VERSION,
    floor: CHAT_MIN_TOP_SIMILARITY,
    mode: RECORD ? 'record' : 'replay',
    tune: { chat: metrics(tune, CHAT_MIN_TOP_SIMILARITY) },
    heldout: { chat: metrics(heldout, CHAT_MIN_TOP_SIMILARITY) },
    tuneFloorSweep: SWEEP.map((floor) => {
      const m = metrics(tune, floor);
      return {
        floor,
        answerRate: m.answerRate,
        answerPrecision: m.answerPrecision,
        unsupportedSentencesSent: m.unsupportedSentencesSent,
        offTargetAnswers: m.offTargetAnswers,
        handoverRecall: m.handoverRecall.overall,
      };
    }),
    tokens,
    liveCalls: provider.liveCalls,
    cassetteMisses: provider.misses,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (RECORD) {
    const kept = Object.fromEntries(Object.entries(cassette).filter(([k]) => provider.used.has(k)));
    writeFileSync(cassettePath, `${JSON.stringify(kept, null, 1)}\n`);
  }
  if (provider.misses > 0) {
    process.stderr.write(
      `\n${String(provider.misses)} cassette miss(es): prompts changed. Re-record with --record.\n`,
    );
    process.exit(1);
  }
  if (args.has('--write-baseline')) {
    const { liveCalls: _l, mode: _m, ...baseline } = report;
    // Written as the repo formats it, so `format:check` stays green after a re-baseline.
    const { format } = await import('prettier');
    writeFileSync(
      join(HERE, 'chat-baseline.json'),
      await format(JSON.stringify(baseline), { parser: 'json' }),
    );
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
