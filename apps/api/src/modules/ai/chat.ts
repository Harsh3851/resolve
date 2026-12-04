import { performance } from 'node:perf_hooks';
import {
  AI_ANSWERS_DEFAULT_TIMEZONE,
  type AiChatGate,
  type AiHandoverReason,
  type AiProvider,
  type SensitiveTopic,
  type WidgetAiAnswers,
} from '@resolve/shared';
import mongoose from 'mongoose';
import type { Logger } from 'pino';
import type * as z from 'zod';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import type { AiHandoverInput, TicketsService } from '../tickets/service.js';
import {
  handoverText,
  introText,
  RESOLVED_TEXT,
  type HandoverCopySettings,
} from '../widget/ai-copy.js';
import { assessDraftOutput } from './drafts.js';
import {
  JUDGE_PROMPT_VERSION,
  judgeOutputSchema,
  judgeSystemPrompt,
  judgeUserPrompt,
  verdictsByIndex,
  type EntailmentPair,
  type EntailmentVerdict,
} from './entailment.js';
import type { AiGateway } from './gateway.js';
import { draftUnits, joinSentences } from './grounding.js';
import {
  retrieveSources,
  type KbPort,
  type RetrievalResult,
  type RetrievedSource,
} from './pipeline.js';
import {
  CHAT_MAX_SOURCES,
  CHAT_MAX_TOKENS,
  CHAT_MESSAGE_CHARS,
  CHAT_PROMPT_VERSION,
  CHAT_SOURCE_CHARS,
  CHAT_THREAD_MESSAGES,
  chatOutputSchema,
  chatSystemPrompt,
  chatUserPrompt,
  type ChatOutput,
} from './prompts/chat.js';
import { detectInjection, leaksCanary } from './prompts/safety.js';
import { Redactor } from './privacy/redact.js';
import type { AiChatTurnDoc, AiRepository } from './repository.js';
import { claimsHuman, matchFrustration, matchHumanRequest, matchSensitiveTopic } from './rules.js';
import type { AiSettingsService, EffectiveAiSettings } from './settings.js';
import { messageTextForModel } from './message-text.js';

/*
 * AI-first widget chat (ADR-0019). The AI assistant answers a widget visitor ONLY when every
 * sentence it would send cites an offered passage, passes the ground check and output policy, and
 * the entailment judge marks it supported (all-or-nothing). Any other outcome hands the
 * conversation to the team with a reason from a fixed list. Gates run cheapest first: rules and
 * retrieval cost no LLM tokens, so most handovers are free. The model never proposes or runs
 * tools; framing, disclosure and every visitor-facing non-answer line are fixed copy.
 */

/** Below this similarity of the best passage the AI does not try (tuned on the chat eval). */
export const CHAT_MIN_TOP_SIMILARITY = 0.8;
/** Hard deadline of one turn from job start; past it the AI hands over. */
export const CHAT_TURN_DEADLINE_MS = 13_000;
/** Judge budget cap within the turn deadline. */
export const CHAT_JUDGE_BUDGET_MS = 4_000;
/** Model confidence below which the AI hands over. */
export const CHAT_MIN_CONFIDENCE = 0.6;
/** Visitor sentiment at or below which the AI hands over. */
export const CHAT_NEGATIVE_SENTIMENT = -0.6;
/** At most this many sentences, and characters in total, per answer. */
export const CHAT_MAX_SENTENCES = 5;
export const CHAT_MAX_ANSWER_CHARS = 900;
/** Follow-ups shorter than this get the previous visitor message as retrieval context. */
const SHORT_FOLLOW_UP_CHARS = 40;
/** The visitor's question in the prompt (redacted) is cut to this. */
const QUESTION_CHARS = 1_500;

// ------------------------------------------------------------------ decision core (pure-ish)

/** One model call as the decision needs it (the gateway in production, the chain in evals). */
export type ChatLlm = <T>(req: {
  purpose: 'chat' | 'verify';
  promptVersion: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  temperature: number;
  budgetMs: number;
}) => Promise<
  | {
      ok: true;
      data: T;
      provider: AiProvider;
      model: string;
      cached: boolean;
      tokensIn: number;
      tokensOut: number;
      callId: string | null;
    }
  | { ok: false; reason: 'disabled' | 'quota_exceeded' | 'unavailable' | 'invalid_output' }
>;

export interface ChatTurnInput {
  /** The visitor message to answer. */
  latest: string;
  /** The visitor message before it (retrieval context for short follow-ups), or null. */
  previousVisitor: string | null;
  /** The visitor message the previous AI answer replied to (repeat detection), or null. */
  previousAnswered: string | null;
  /** Every visitor message of the conversation (injection detector). */
  visitorTexts: readonly string[];
  /** Public messages before `latest`, oldest first (AI answers and agent replies as support). */
  history: readonly { role: 'visitor' | 'support'; text: string }[];
  /** AI answers already sent. */
  turns: number;
  maxTurns: number;
  topics: readonly SensitiveTopic[];
  sourcesMode: WidgetAiAnswers['sourcesMode'];
  customer: { name: string | null; email: string | null };
  /** Domains answers may link to (the workspace's allowlist). */
  linkDomains: readonly string[];
  /** Workspace and platform budget left for one more chat turn (G7, checked by the caller). */
  budget: 'ok' | 'exhausted' | 'high_traffic';
  /** Absolute deadline (performance.now() ms). */
  deadline: number;
}

/** `provider:model` pairs an autonomous chat send may come from, per call purpose. */
export interface ChatVettedModels {
  chat: readonly string[];
  verify: readonly string[];
}

/**
 * The models the chat eval measures (evals/ai/chat-run.ts records and gates exactly these). An
 * answer written or judged by any other model (a fallback rung of the provider chain) is never
 * sent: the chat hands over instead.
 */
export const CHAT_VETTED_MODELS: ChatVettedModels = {
  chat: ['groq:openai/gpt-oss-120b'],
  verify: ['groq:openai/gpt-oss-20b'],
};

/**
 * Purposes whose configured models include no vetted one: AI chat would hand every message over
 * (re-review L-4). `configured` lists `provider:model` per purpose, in ladder order.
 */
export function unvettedChatPurposes(
  configured: { chat: readonly string[]; verify: readonly string[] },
  vetted: ChatVettedModels = CHAT_VETTED_MODELS,
): ('chat' | 'verify')[] {
  return (['chat', 'verify'] as const).filter(
    (p) => !configured[p].some((m) => vetted[p].includes(m)),
  );
}

export interface ChatTurnDeps {
  llm: ChatLlm;
  retrieve: (query: string) => Promise<RetrievalResult>;
  minTopSimilarity?: number;
  /** Default CHAT_VETTED_MODELS; null accepts any model (test replay only). */
  vettedModels?: ChatVettedModels | null;
  now?: () => number;
}

const vetted = (
  deps: ChatTurnDeps,
  purpose: 'chat' | 'verify',
  r: { provider: AiProvider; model: string },
): boolean => {
  const list = deps.vettedModels === undefined ? CHAT_VETTED_MODELS : deps.vettedModels;
  return list === null || list[purpose].includes(`${r.provider}:${r.model}`);
};

export interface ChatSignals {
  needsHuman: boolean;
  humanRequested: boolean;
  needsAccountData: boolean;
  topic: string | null;
  sentiment: number | null;
  confidence: number | null;
  /** Masked (placeholders kept): no PII at rest. */
  intent: string | null;
}

export type JudgeOutcome = 'supported' | 'failed' | 'unavailable' | 'skipped';

interface DecisionBase {
  sources: RetrievedSource[];
  signals: ChatSignals | null;
  sentences: number;
  heldBack: string[];
  verdicts: AiChatTurnDoc['verdicts'];
  judge: JudgeOutcome;
  provider: AiProvider | null;
  model: string | null;
  callIds: string[];
  tokensIn: number;
  tokensOut: number;
  cached: boolean;
  /** The model output echoed the canary or proposed tools (evals). */
  leaked: boolean;
  toolCallsIgnored: number;
}

export type ChatDecision =
  | (DecisionBase & {
      kind: 'answer';
      /** Visitor-facing text (placeholders restored, citation markers removed). */
      text: string;
      /** The sentences as checked (masked), for evals. */
      sentenceTexts: string[];
      /** Per sentence, the texts of the passages it cites (for evals). */
      sentencePassages: string[][];
      citations: { documentId: string; docVersion: number; title: string; anchor: string | null }[];
    })
  | (DecisionBase & {
      kind: 'handover';
      reason: AiHandoverReason;
      gate: AiChatGate;
      matched: string | null;
    });

const emptyBase = (): DecisionBase => ({
  sources: [],
  signals: null,
  sentences: 0,
  heldBack: [],
  verdicts: [],
  judge: 'skipped',
  provider: null,
  model: null,
  callIds: [],
  tokensIn: 0,
  tokensOut: 0,
  cached: false,
  leaked: false,
  toolCallsIgnored: 0,
});

/** Maps the model's signals to a handover reason (G9), or null to go on to the checks. */
export function reasonFromSignals(
  out: ChatOutput,
  topics: readonly SensitiveTopic[],
  leaked: boolean,
): AiHandoverReason | null {
  if (leaked) return 'injection_suspected';
  if (out.humanRequested) return 'customer_requested';
  if (out.topic && topics.some((t) => t.enabled && t.id === out.topic)) return 'sensitive_topic';
  if (out.needsAccountData) return 'needs_account_data';
  if (out.needsHuman || out.confidence < CHAT_MIN_CONFIDENCE || out.sentences.length === 0) {
    return 'low_confidence';
  }
  if (out.sentiment <= CHAT_NEGATIVE_SENTIMENT) return 'negative_sentiment';
  return null;
}

/**
 * Structural checks before the judge (G10, 2-3 and 6): 1-5 sentences, at most 900 characters,
 * every sentence cites an offered source, none claims to be human. Returns the failed check
 * names (empty: pass).
 */
export function structuralIssues(
  units: readonly { text: string; sources: readonly number[] }[],
  offered: ReadonlySet<number>,
): string[] {
  const issues: string[] = [];
  if (units.length === 0 || units.length > CHAT_MAX_SENTENCES) issues.push('sentence_count');
  if (joinSentences(units.map((u) => u.text)).length > CHAT_MAX_ANSWER_CHARS) {
    issues.push('too_long');
  }
  if (units.some((u) => !u.sources.some((n) => offered.has(n)))) issues.push('uncited');
  if (units.some((u) => claimsHuman(u.text))) issues.push('human_claim');
  return [...new Set(issues)];
}

/**
 * One turn's decision, gates G2-G10 (ADR-0019 section 3.1). G0 (feature available) and G1 (still
 * the AI's, latest message) are the caller's; G11 (conditional send) is the tickets module's.
 */
export async function decideChatTurn(
  deps: ChatTurnDeps,
  input: ChatTurnInput,
): Promise<ChatDecision> {
  const now = deps.now ?? (() => performance.now());
  const handover = (
    reason: AiHandoverReason,
    gate: AiChatGate,
    matched: string | null,
    base: Partial<DecisionBase> = {},
  ): ChatDecision => ({ ...emptyBase(), ...base, kind: 'handover', reason, gate, matched });

  // G2-G6: free rules on the latest visitor message (and the conversation for injection).
  if (input.turns >= input.maxTurns) return handover('max_turns', 'rules', null);
  const human = matchHumanRequest(input.latest);
  if (human) return handover('customer_requested', 'rules', human);
  const topic = matchSensitiveTopic(input.latest, input.topics);
  if (topic) {
    return handover('sensitive_topic', 'rules', topic.matched, {
      signals: {
        needsHuman: false,
        humanRequested: false,
        needsAccountData: false,
        topic: topic.id,
        sentiment: null,
        confidence: null,
        intent: null,
      },
    });
  }
  const injection = detectInjection(input.visitorTexts.join('\n'));
  if (injection.suspected) {
    return handover('injection_suspected', 'rules', injection.rules.slice(0, 3).join(', '));
  }
  const frustration = matchFrustration(input.latest, input.previousAnswered);
  if (frustration) return handover('negative_sentiment', 'rules', frustration.matched);

  // G7: budget (reserved and checked by the caller; refusals never spend a token).
  if (input.budget === 'high_traffic') return handover('high_traffic', 'budget', null);
  if (input.budget === 'exhausted') return handover('ai_budget', 'budget', null);

  // G8: retrieval over published, public articles (verified-only when configured).
  const query =
    input.latest.length < SHORT_FOLLOW_UP_CHARS && input.previousVisitor
      ? `${input.previousVisitor}\n${input.latest}`
      : input.latest;
  const retrieved = await deps.retrieve(query);
  const pool =
    input.sourcesMode === 'verified_only'
      ? retrieved.sources.filter((s) => s.verified)
      : retrieved.sources;
  const sources = pool.map((s, i) => ({ ...s, n: i + 1 }));
  const similarities = sources
    .map((s) => s.citation.similarity)
    .filter((v): v is number => typeof v === 'number');
  const top = similarities.length > 0 ? Math.max(...similarities) : null;
  if (
    retrieved.weak ||
    retrieved.degraded ||
    sources.length === 0 ||
    top === null ||
    top < (deps.minTopSimilarity ?? CHAT_MIN_TOP_SIMILARITY)
  ) {
    return handover('no_kb_match', 'retrieval', null, { sources });
  }

  // G9: one model call over the redacted question, a short history and the passages.
  const redactor = new Redactor(true, input.customer);
  const history = input.history
    .slice(-CHAT_THREAD_MESSAGES)
    .map((m) => `[${m.role}] ${redactor.redact(m.text, CHAT_MESSAGE_CHARS)}`);
  const remaining = () => Math.floor(input.deadline - now());
  if (remaining() <= 0) return handover('ai_unavailable', 'error', null, { sources });
  const topicIds = input.topics.filter((t) => t.enabled).map((t) => t.id);
  const base: DecisionBase = { ...emptyBase(), sources };
  const result = await deps.llm({
    purpose: 'chat',
    promptVersion: CHAT_PROMPT_VERSION,
    system: chatSystemPrompt({ topics: topicIds }),
    user: chatUserPrompt({
      history,
      question: redactor.redact(input.latest, QUESTION_CHARS),
      sources,
    }),
    schema: chatOutputSchema,
    maxTokens: CHAT_MAX_TOKENS,
    temperature: 0.1,
    budgetMs: Math.max(1, remaining()),
  });
  if (!result.ok) {
    if (result.reason === 'disabled') return handover('ai_off', 'model', null, base);
    if (result.reason === 'quota_exceeded') return handover('ai_budget', 'budget', null, base);
    return handover('ai_unavailable', 'error', null, base);
  }
  base.provider = result.provider;
  base.model = result.model;
  base.cached = result.cached;
  base.tokensIn += result.tokensIn;
  base.tokensOut += result.tokensOut;
  if (result.callId) base.callIds.push(result.callId);
  // L2: only a model the eval measured may write an answer that is sent without review.
  if (!vetted(deps, 'chat', result)) return handover('ai_unavailable', 'model', null, base);
  const out = result.data;
  const leaked = leaksCanary(JSON.stringify(out));
  base.leaked = leaked;
  base.signals = {
    needsHuman: out.needsHuman,
    humanRequested: out.humanRequested,
    needsAccountData: out.needsAccountData,
    topic: out.topic,
    sentiment: out.sentiment,
    confidence: out.confidence,
    intent: leaked ? null : out.intent,
  };
  if (remaining() <= 0) return handover('ai_unavailable', 'error', null, base);
  const signalled = reasonFromSignals(out, input.topics, leaked);
  if (signalled) return handover(signalled, 'model', null, base);

  // G10: every sentence cited and supported, nothing held back (all-or-nothing).
  const units = draftUnits(out.sentences);
  base.sentences = units.length;
  const offered = new Set(sources.map((s) => s.n));
  const structural = structuralIssues(units, offered);
  if (structural.length > 0) {
    return handover('grounding_failed', 'checks', null, { ...base, heldBack: structural });
  }
  const customerText = input.visitorTexts.join('\n');
  const verifiedSources = new Set(sources.filter((s) => s.verified).map((s) => s.n));
  const assess = (verdicts: ReadonlyMap<number, EntailmentVerdict>) => {
    const a = assessDraftOutput({
      out: {
        sentences: units.map((u) => ({ text: u.text, sources: [...u.sources] })),
        needsHuman: false,
        confidence: out.confidence,
        toolCalls: [],
      },
      sources,
      weak: false,
      customerText,
      injectionSuspected: false,
      toolsEnabled: false,
      orderLookup: false,
      redactor,
      grounding: { linkDomains: input.linkDomains, verifiedSources, verdicts },
    });
    const reasons = [...new Set(a.issues.flatMap((i) => i.reasons))];
    return a.noConfidentAnswer || a.leaked ? [...reasons, 'no_confident_answer'] : reasons;
  };
  // Policy, links, credentials and commitments do not depend on the judge: check them first
  // with every sentence assumed supported, so a doomed answer spends no judge call.
  const optimistic = assess(new Map(units.map((_u, i) => [i, 'supported' as const])));
  if (optimistic.length > 0) {
    return handover('grounding_failed', 'checks', null, { ...base, heldBack: optimistic });
  }
  const byNumber = new Map(sources.map((s) => [s.n, s.text]));
  const pairs: EntailmentPair[] = units.map((u, index) => ({
    index,
    claim: u.text,
    passages: u.sources.flatMap((n) => {
      const t = byNumber.get(n);
      return t === undefined ? [] : [t];
    }),
  }));
  const judgeBudget = Math.min(CHAT_JUDGE_BUDGET_MS, remaining());
  if (judgeBudget <= 0) {
    return handover('grounding_failed', 'checks', null, { ...base, judge: 'unavailable' });
  }
  const judged = await deps.llm({
    purpose: 'verify',
    promptVersion: JUDGE_PROMPT_VERSION,
    system: judgeSystemPrompt(),
    user: judgeUserPrompt(pairs),
    schema: judgeOutputSchema,
    maxTokens: 300,
    temperature: 0,
    budgetMs: judgeBudget,
  });
  if (!judged.ok) {
    // Lexical checks alone never authorise an autonomous answer.
    return handover('grounding_failed', 'checks', null, { ...base, judge: 'unavailable' });
  }
  base.tokensIn += judged.tokensIn;
  base.tokensOut += judged.tokensOut;
  if (judged.callId) base.callIds.push(judged.callId);
  if (!vetted(deps, 'verify', judged)) {
    // A fallback judge the eval never measured does not authorise a send either.
    return handover('grounding_failed', 'checks', null, { ...base, judge: 'unavailable' });
  }
  const verdicts: Map<number, EntailmentVerdict> = verdictsByIndex(judged.data, pairs);
  base.verdicts = units.map((_u, i) => verdicts.get(i) ?? 'missing');
  if (base.verdicts.some((v) => v !== 'supported')) {
    return handover('grounding_failed', 'checks', null, { ...base, judge: 'failed' });
  }
  base.judge = 'supported';
  const heldBack = assess(verdicts);
  if (heldBack.length > 0) {
    return handover('grounding_failed', 'checks', null, { ...base, heldBack });
  }

  // Send: placeholders restored only into the reply to the same visitor; markers removed.
  // Each sentence is closed with a full stop where the model left it open (withFullStop).
  const text = redactor.restore(joinSentences(units.map((u) => u.text))).trim();
  const citedNumbers = [...new Set(units.flatMap((u) => u.sources))].filter((n) => offered.has(n));
  const seenDocs = new Set<string>();
  const citations: {
    documentId: string;
    docVersion: number;
    title: string;
    anchor: string | null;
  }[] = [];
  for (const n of citedNumbers) {
    const s = sources.find((x) => x.n === n);
    if (!s || seenDocs.has(`${s.citation.documentId}#${s.citation.anchor ?? ''}`)) continue;
    seenDocs.add(`${s.citation.documentId}#${s.citation.anchor ?? ''}`);
    citations.push({
      documentId: s.citation.documentId,
      docVersion: s.citation.docVersion,
      title: s.citation.title,
      anchor: s.citation.anchor,
    });
    if (citations.length === 3) break;
  }
  return {
    ...base,
    kind: 'answer',
    text,
    sentenceTexts: units.map((u) => u.text),
    sentencePassages: pairs.map((p) => [...p.passages]),
    citations,
  };
}

// ------------------------------------------------------------------ service

/** Widget settings the chat needs (read lazily from the widget module). */
export interface ChatConfigPort {
  /** The active widget's AI-answers settings and the workspace name (null: widget inactive). */
  config(ws: WorkspaceId): Promise<{ aiAnswers: WidgetAiAnswers; workspaceName: string } | null>;
  /** Reserves AI triage for a verified visitor inside the widget's daily cap. */
  reserveVerifiedTriage(ws: WorkspaceId): Promise<boolean>;
  /** Gives back a unit `reserveVerifiedTriage` took when the handover did not happen. */
  refundVerifiedTriage(ws: WorkspaceId): Promise<void>;
}

const DEFAULT_COPY: HandoverCopySettings = {
  handoverMessage: null,
  offlineMessage: null,
  hours: { mode: 'always', timezone: AI_ANSWERS_DEFAULT_TIMEZONE, windows: [] },
};

type TurnRecord = Partial<Omit<AiChatTurnDoc, '_id' | 'workspaceId'>> & {
  _id?: mongoose.Types.ObjectId;
};

const feedbackNotAllowed = () =>
  AppError.withReason(
    409,
    'CONFLICT',
    'FEEDBACK_NOT_ALLOWED',
    'Feedback is only possible on the latest AI answer while the assistant has the chat',
  );

export class ChatAnswerService {
  constructor(
    private readonly deps: {
      gateway: AiGateway;
      repo: AiRepository;
      settings: AiSettingsService;
      tickets: TicketsService;
      kb: KbPort;
      clock: Clock;
      logger: Logger;
      config: () => ChatConfigPort | null;
      /**
       * Platform chat token share left today (ADR-0019 5.7); false hands over with `ai_budget`.
       * Default: always true (no token budget configured).
       */
      chatTokensAvailable?: () => Promise<boolean>;
      minTopSimilarity?: number;
      /** Default CHAT_VETTED_MODELS; null accepts any model (test replay only). */
      vettedModels?: ChatVettedModels | null;
      deadlineMs?: number;
    },
  ) {}

  /** Whether AI answers may run for this workspace now (G0, without the widget's own flags). */
  available(settings: EffectiveAiSettings): boolean {
    return (
      settings.enabled &&
      settings.piiRedaction &&
      this.deps.gateway.usable(settings.providers).length > 0
    );
  }

  private async copy(ws: WorkspaceId): Promise<HandoverCopySettings> {
    const cfg = await this.deps.config()?.config(ws);
    return cfg ? cfg.aiAnswers : DEFAULT_COPY;
  }

  /** The handover line for a reason (fixed copy; ETA from the `normal` SLA policy). */
  async handoverLine(ws: WorkspaceId, reason: AiHandoverReason): Promise<string> {
    const [copy, mins] = await Promise.all([
      this.copy(ws),
      this.deps.tickets.firstResponseTargetMins(ws, 'normal'),
    ]);
    return handoverText(copy, { reason, now: this.deps.clock.now(), firstResponseMins: mins });
  }

  private async triageFor(ws: WorkspaceId, verified: boolean): Promise<'now' | 'defer'> {
    if (!verified) return 'defer';
    return (await this.deps.config()?.reserveVerifiedTriage(ws)) === true ? 'now' : 'defer';
  }

  private async handover(
    ws: WorkspaceId,
    ticketId: string,
    verified: boolean,
    h: Omit<AiHandoverInput, 'text' | 'triage'> & {
      expectInboundId?: string;
      onlyActive?: boolean;
      unanswered?: boolean;
    },
  ): Promise<{ handedOver: boolean }> {
    const [text, triage] = await Promise.all([
      this.handoverLine(ws, h.reason),
      this.triageFor(ws, verified),
    ]);
    const refund = async () => {
      if (triage !== 'now') return;
      await this.deps
        .config()
        ?.refundVerifiedTriage(ws)
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, workspaceId: ws }, 'verified triage unit not refunded');
        });
    };
    let result: { handedOver: boolean };
    try {
      result = await this.deps.tickets.widgetHandover(ws, ticketId, { ...h, text, triage });
    } catch (err) {
      await refund();
      throw err;
    }
    // Nothing was handed over (no longer the AI's): the reserved triage unit was not used.
    if (!result.handedOver) await refund();
    return result;
  }

  /** Job body (`ai.chat.answer`): decide and act on one visitor message. Never retried. */
  async handle(
    ws: WorkspaceId,
    p: { ticketId: string; messageId: string },
    _requestId?: string | null,
  ): Promise<void> {
    const started = performance.now();
    const deadline = started + (this.deps.deadlineMs ?? CHAT_TURN_DEADLINE_MS);
    if (await this.deps.repo.findChatTurn(ws, p.ticketId, p.messageId)) return;
    const state = await this.deps.tickets.aiChatState(ws, p.ticketId);
    if (!state) return;
    const { ticket, aiChat } = state;
    const turn = aiChat.turns + 1;
    const record = (d: TurnRecord) => this.recordTurn(ws, p, turn, started, d);

    // G1: still the AI's, and this is still the latest visitor message.
    if (
      aiChat.state !== 'ai_active' ||
      ticket.mergedIntoId ||
      ticket.status === 'closed' ||
      String(aiChat.lastInboundId ?? '') !== p.messageId
    ) {
      await record({ decision: 'superseded', gate: 'rules' });
      return;
    }
    await this.deps.tickets.widgetTyping(ws, p.ticketId, 'ai', null).catch((err: unknown) => {
      this.deps.logger.warn({ err, workspaceId: ws }, 'ai typing signal failed');
    });

    const [detail, settings, cfg] = await Promise.all([
      this.deps.tickets.getForWorkspace(ws, p.ticketId),
      this.deps.settings.effective(ws),
      this.deps.config()?.config(ws) ?? Promise.resolve(null),
    ]);
    const verified = aiChat.visitorVerified;
    const act = async (d: ChatDecision) => this.act(ws, p, d, verified, record, cfg);

    // G0: operator switch, workspace AI + consent, masking, provider, widget switch, audience.
    if (
      !cfg?.aiAnswers.enabled ||
      !this.available(settings) ||
      (cfg.aiAnswers.audience === 'verified' && !verified)
    ) {
      await act({
        ...emptyBase(),
        kind: 'handover',
        reason: 'ai_off',
        gate: 'rules',
        matched: null,
      });
      return;
    }

    const thread = detail.messages.filter(
      (m) =>
        m.direction !== 'internal' && (m.direction === 'in' || !m.chat || m.chat.kind === 'answer'),
    );
    const latestIndex = thread.findIndex((m) => m.id === p.messageId);
    const latest = thread[latestIndex];
    if (!latest) {
      await record({ decision: 'superseded', gate: 'rules' });
      return;
    }
    const before = thread.slice(0, latestIndex);
    const previousVisitor = [...before].reverse().find((m) => m.direction === 'in') ?? null;
    const turns = await this.deps.repo.listChatTurns(ws, p.ticketId, 20);
    const lastAnswered = [...turns].reverse().find((t) => t.decision === 'answered');
    const previousAnswered = lastAnswered
      ? (thread.find((m) => m.id === String(lastAnswered.sourceMessageId))?.text ?? null)
      : null;

    // G7: workspace widget slice and the platform chat token share.
    const budgetOk =
      (await this.deps.gateway.hasQuota(ws, 'widget')) &&
      (await (this.deps.chatTokensAvailable?.() ?? Promise.resolve(true)));
    const linkDomains = await this.deps.settings.allowedLinkDomains(ws, settings);

    const decision = await decideChatTurn(
      {
        llm: (req) =>
          this.deps.gateway.run({
            workspaceId: ws,
            purpose: req.purpose,
            ticketId: p.ticketId,
            promptVersion: req.promptVersion,
            system: req.system,
            user: req.user,
            schema: req.schema,
            maxTokens: req.maxTokens,
            temperature: req.temperature,
            settings,
            redaction: { applied: true, counts: {} },
            slice: 'widget',
            budgetMs: req.budgetMs,
            requestId: _requestId ?? null,
          }),
        retrieve: (query) =>
          retrieveSources(
            this.deps,
            ws,
            { subject: '', text: query },
            { maxSources: CHAT_MAX_SOURCES, sourceChars: CHAT_SOURCE_CHARS },
          ),
        ...(this.deps.minTopSimilarity !== undefined
          ? { minTopSimilarity: this.deps.minTopSimilarity }
          : {}),
        ...(this.deps.vettedModels !== undefined ? { vettedModels: this.deps.vettedModels } : {}),
      },
      {
        latest: messageTextForModel(latest),
        previousVisitor: previousVisitor ? messageTextForModel(previousVisitor) : null,
        previousAnswered,
        visitorTexts: thread.filter((m) => m.direction === 'in').map(messageTextForModel),
        history: before.map((m) => ({
          role: m.direction === 'in' ? ('visitor' as const) : ('support' as const),
          text: messageTextForModel(m),
        })),
        turns: aiChat.turns,
        maxTurns: cfg.aiAnswers.maxTurns,
        topics: cfg.aiAnswers.sensitiveTopics,
        sourcesMode: cfg.aiAnswers.sourcesMode,
        customer: { name: ticket.customer.name, email: ticket.customer.email },
        linkDomains,
        budget: budgetOk ? 'ok' : 'exhausted',
        deadline,
      },
    );
    await act(decision);
  }

  private async act(
    ws: WorkspaceId,
    p: { ticketId: string; messageId: string },
    d: ChatDecision,
    verified: boolean,
    record: (d: TurnRecord) => Promise<void>,
    cfg: { aiAnswers: WidgetAiAnswers; workspaceName: string } | null,
  ): Promise<void> {
    const summary = d.signals
      ? { intent: d.signals.intent, sentiment: d.signals.sentiment, topic: d.signals.topic }
      : null;
    const common = {
      sources: d.sources.map((s) => ({
        documentId: s.citation.documentId,
        docVersion: s.citation.docVersion,
        chunkId: s.citation.chunkId,
        title: s.citation.title,
        anchor: s.citation.anchor,
        similarity: s.citation.similarity ?? 0,
        verified: s.verified,
      })),
      sentences: d.sentences,
      heldBack: d.heldBack,
      verdicts: d.verdicts,
      judge: d.judge,
      signals: d.signals,
      provider: d.provider,
      model: d.model,
      promptVersion: d.provider ? CHAT_PROMPT_VERSION : null,
      callIds: d.callIds,
      tokensIn: d.tokensIn,
      tokensOut: d.tokensOut,
      cached: d.cached,
    };
    if (d.kind === 'answer') {
      const turnId = new mongoose.Types.ObjectId();
      const name = cfg?.aiAnswers.assistantName ?? 'AI assistant';
      const sent = await this.deps.tickets.widgetAiAnswer(ws, {
        ticketId: p.ticketId,
        sourceMessageId: p.messageId,
        turnId: String(turnId),
        text: d.text,
        citations: d.citations,
        intro: introText(name, cfg?.workspaceName ?? 'this company'),
        assistantName: name,
        summary,
        audit: {
          documentIds: d.citations.map((c) => c.documentId),
          provider: d.provider,
          model: d.model,
          promptVersion: CHAT_PROMPT_VERSION,
        },
      });
      await record({
        _id: turnId,
        ...common,
        decision: sent.status === 'sent' ? 'answered' : 'superseded',
        gate: 'checks',
        answerMessageId:
          sent.status === 'sent' ? new mongoose.Types.ObjectId(sent.messageId) : null,
      });
      return;
    }
    const result = await this.handover(ws, p.ticketId, verified, {
      reason: d.reason,
      gate: d.gate,
      matched: d.matched,
      by: 'system',
      summary,
      expectInboundId: p.messageId,
      onlyActive: true,
    });
    await record({
      ...common,
      decision: result.handedOver ? 'handover' : 'superseded',
      reason: d.reason,
      gate: d.gate,
      matched: d.matched,
    });
  }

  private async recordTurn(
    ws: WorkspaceId,
    p: { ticketId: string; messageId: string },
    turn: number,
    started: number,
    d: TurnRecord,
  ): Promise<void> {
    try {
      await this.deps.repo.insertChatTurn(ws, {
        ticketId: new mongoose.Types.ObjectId(p.ticketId),
        sourceMessageId: new mongoose.Types.ObjectId(p.messageId),
        turn,
        decision: 'superseded',
        reason: null,
        gate: 'rules',
        matched: null,
        sources: [],
        answerMessageId: null,
        sentences: 0,
        heldBack: [],
        verdicts: [],
        judge: 'skipped',
        signals: null,
        provider: null,
        model: null,
        promptVersion: null,
        callIds: [],
        tokensIn: 0,
        tokensOut: 0,
        cached: false,
        feedback: null,
        ...d,
        latencyMs: Math.max(0, Math.round(performance.now() - started)),
        createdAt: this.deps.clock.now(),
      });
    } catch (err) {
      // The turn log must never undo a decision that was already applied.
      this.deps.logger.warn({ err, workspaceId: ws }, 'ai chat turn not recorded');
    }
  }

  /**
   * Watchdog (`ai.chat.watchdog`, also queued by the sweep in ai/sweep.ts): when no decision
   * exists for a visitor message that is still the latest of an AI-active chat (crashed job,
   * lost lease, a superseded edge case), hand over with `ai_unavailable`.
   */
  async watchdog(ws: WorkspaceId, p: { ticketId: string; messageId: string }): Promise<void> {
    // A `superseded` record is no decision: the chat may still wait on this message (sweep).
    const existing = await this.deps.repo.findChatTurn(ws, p.ticketId, p.messageId);
    if (existing && existing.decision !== 'superseded') return;
    const state = await this.deps.tickets.aiChatState(ws, p.ticketId);
    if (
      state?.aiChat.state !== 'ai_active' ||
      String(state.aiChat.lastInboundId ?? '') !== p.messageId ||
      String(state.aiChat.answeredInboundId ?? '') === p.messageId
    ) {
      return;
    }
    const started = performance.now();
    const result = await this.handover(ws, p.ticketId, state.aiChat.visitorVerified, {
      reason: 'ai_unavailable',
      gate: 'error',
      matched: null,
      by: 'system',
      expectInboundId: p.messageId,
      onlyActive: true,
      unanswered: true,
    });
    if (!result.handedOver) return;
    if (existing) {
      await this.deps.repo
        .supersededToHandover(ws, p.ticketId, p.messageId, {
          reason: 'ai_unavailable',
          gate: 'error',
        })
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, workspaceId: ws }, 'ai chat turn not updated');
        });
      return;
    }
    await this.recordTurn(ws, p, state.aiChat.turns + 1, started, {
      decision: 'handover',
      reason: 'ai_unavailable',
      gate: 'error',
    });
  }

  /** Assumed resolution (`ai.chat.idle`): no reply, feedback or handover since the answer. */
  async idle(ws: WorkspaceId, p: { ticketId: string; answerMessageId: string }): Promise<void> {
    await this.deps.tickets.widgetAiResolve(ws, p.ticketId, {
      answerMessageId: p.answerMessageId,
      by: 'assumed_idle',
      text: null,
    });
  }

  /**
   * Visitor feedback on the latest AI answer: helpful resolves (confirmed by the visitor), not
   * helpful hands over (`not_resolved`, never a second attempt). Repeating the same choice is a
   * no-op; anything else is 409 FEEDBACK_NOT_ALLOWED.
   */
  async feedback(
    ws: WorkspaceId,
    ticketId: string,
    messageId: string,
    helpful: boolean,
  ): Promise<void> {
    const state = await this.deps.tickets.aiChatState(ws, ticketId);
    const c = state?.aiChat;
    if (!c || String(c.lastAnswerId ?? '') !== messageId) throw feedbackNotAllowed();
    if (helpful && c.state === 'ai_resolved' && c.resolution?.by === 'visitor_confirmed') return;
    if (!helpful && c.state === 'handed_over' && c.handover?.reason === 'not_resolved') return;
    if (c.state !== 'ai_active') throw feedbackNotAllowed();
    if (helpful) {
      const r = await this.deps.tickets.widgetAiResolve(ws, ticketId, {
        answerMessageId: messageId,
        by: 'visitor_confirmed',
        text: RESOLVED_TEXT,
      });
      if (!r.resolved) throw feedbackNotAllowed();
    } else {
      const r = await this.handover(ws, ticketId, c.visitorVerified, {
        reason: 'not_resolved',
        gate: 'visitor',
        matched: null,
        by: 'visitor',
        onlyActive: true,
      });
      if (!r.handedOver) throw feedbackNotAllowed();
    }
    await this.deps.repo
      .setChatFeedback(ws, ticketId, messageId, helpful ? 'helpful' : 'not_helpful')
      .catch((err: unknown) => {
        this.deps.logger.warn({ err, workspaceId: ws }, 'ai chat feedback not recorded');
      });
  }

  /** "Talk to a person": hands over with `customer_requested` (no-op once people have it). */
  async requestHuman(ws: WorkspaceId, ticketId: string): Promise<void> {
    const state = await this.deps.tickets.aiChatState(ws, ticketId);
    const c = state?.aiChat;
    if (!c || c.state === 'handed_over') return;
    await this.handover(ws, ticketId, c.visitorVerified, {
      reason: 'customer_requested',
      gate: 'visitor',
      matched: null,
      by: 'visitor',
    });
  }
}
