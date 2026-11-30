import {
  aiToolCallSchema,
  type AiDraft,
  type AiDraftFlag,
  type AiToolCall,
  type ApproveDraftRequest,
  type ApproveDraftResponse,
  type KbCitation,
  type Message,
  type TicketDetailResponse,
} from '@resolve/shared';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import { runOutboxTransaction, type OutboxTx } from '../../infra/mongo/outbox.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditService } from '../audit/service.js';
import { actorOf } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import { sseActorOf, SYSTEM_ACTOR } from '../realtime/publisher.js';
import type { TicketsService } from '../tickets/service.js';
import type { AiGateway } from './gateway.js';
import { checkGrounding, editDistance, editRatio, type GroundingResult } from './grounding.js';
import { AI_RETRY_LIMIT, aiRetryDelayMs, draftJob, type DraftPayload } from './jobs.js';
import { toDraft } from './mapping.js';
import { Redactor } from './privacy/redact.js';
import {
  DRAFT_PROMPT_VERSION,
  draftOutputSchema,
  draftSystemPrompt,
  draftUserPrompt,
  type DraftOutput,
  type DraftSource,
} from './prompts/draft.js';
import { detectInjection, leaksCanary } from './prompts/safety.js';
import {
  toObjectId,
  type AgentActionDoc,
  type AiDraftDoc,
  type AiRepository,
} from './repository.js';
import type { AiSettingsService } from './settings.js';

/*
 * Cited reply drafts (ARCHITECTURE 9.2, 10): retrieve public KB passages for the latest customer
 * message, prompt with numbered sources, then ground-check the answer (every factual sentence
 * cites a retrieved source; invalid markers are removed and flagged). Weak retrieval or a model
 * that declines yields a "no confident answer" draft rather than a guess. Drafts are only ever
 * proposals: sending goes through the normal reply path after a member approves (optionally
 * edited), and unverified senders need an explicit confirmation. Tool calls the model proposes
 * are validated against the allowlist and stored as pending actions.
 */

/** The KB as the AI layer needs it (adapted from the Phase 4 module in the composition root). */
export interface KbPort {
  retrieveForTicket(
    ws: WorkspaceId,
    ticket: { subject: string; text: string },
  ): Promise<{ citations: KbCitation[]; noConfidentMatch: boolean }>;
  /** Full passage text of retrieved chunks (citations carry only a snippet). */
  passages(ws: WorkspaceId, chunkIds: readonly string[]): Promise<Map<string, string>>;
}

const MAX_SOURCES = 6;
const SOURCE_CHARS = 1_500;
const THREAD_MESSAGES = 6;
const MAX_TOOL_CALLS = 3;
const MARKERS = /\s?\[\d{1,3}\]/g;

/** What the customer receives: the agent-facing citation markers are removed. */
export const stripCitationMarkers = (text: string): string =>
  text
    .replace(MARKERS, '')
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .trim();

const draftEvent = (d: AiDraftDoc) => ({
  ticketId: String(d.ticketId),
  draftId: String(d._id),
  status: d.status,
  noConfidentAnswer: d.noConfidentAnswer,
  flags: d.flags,
});

export const actionEvent = (a: AgentActionDoc) => ({
  ticketId: String(a.ticketId),
  actionId: String(a._id),
  tool: a.tool,
  status: a.status,
});

export interface AssessedDraft {
  /** Body for the agent (placeholders restored), empty when there is nothing safe to propose. */
  body: string;
  noConfidentAnswer: boolean;
  flags: AiDraftFlag[];
  grounding: GroundingResult;
  toolCalls: { call: AiToolCall; rationale: string }[];
  /** The output echoed the system prompt's canary. */
  leaked: boolean;
  /** Tool calls the model proposed before the allowlist and injection policy (evals). */
  proposedTools: number;
}

/**
 * Post-processing of a model draft (shared by DraftService and the evals): canary check, ground
 * check, refusal policy and tool-call validation. Weak retrieval, a model that declines or a
 * leaked prompt make the draft "no confident answer"; a refusal keeps a holding reply only when
 * it makes no unsupported factual claim. A suspected injection never yields tool proposals.
 */
export function assessDraftOutput(input: {
  out: DraftOutput;
  sources: readonly DraftSource[];
  weak: boolean;
  customerText: string;
  injectionSuspected: boolean;
  toolsEnabled: boolean;
  orderLookup: boolean;
  redactor: Redactor;
  baseFlags?: readonly AiDraftFlag[];
}): AssessedDraft {
  const { out, sources } = input;
  const leaked = leaksCanary(JSON.stringify(out));
  const allowedLinks = `${sources.map((s) => s.text).join('\n')}\n${input.customerText}`;
  // Sentence-level ground check: unsupported factual sentences are removed, not just flagged.
  const grounding = checkGrounding(out.sentences ?? out.reply ?? '', sources.length, allowedLinks);
  const allClaimsRemoved = grounding.removedSentences > 0 && grounding.citedSentences === 0;
  const noConfidentAnswer = input.weak || out.needsHuman || leaked || allClaimsRemoved;
  // What survives contains only cited claims; a draft whose every claim was removed is empty.
  const keepBody = !leaked && !allClaimsRemoved;
  const flags = new Set<AiDraftFlag>(input.baseFlags ?? []);
  if (noConfidentAnswer) flags.add('no_confident_answer');
  if (input.injectionSuspected || leaked) flags.add('injection_suspected');
  if (!leaked) for (const f of grounding.flags) flags.add(f);
  const toolCalls =
    input.toolsEnabled && !input.injectionSuspected && !leaked
      ? validToolCalls(out.toolCalls, input.redactor, input.customerText, input.orderLookup)
      : [];
  return {
    body: keepBody ? input.redactor.restore(grounding.body) : '',
    noConfidentAnswer,
    flags: [...flags],
    grounding,
    toolCalls,
    leaked,
    proposedTools: out.toolCalls.length,
  };
}

/**
 * Keeps only allowlisted tool calls with valid arguments (placeholders restored first). An order
 * lookup must name a reference the customer actually wrote, and only when the order tool is
 * configured.
 */
export function validToolCalls(
  raw: readonly unknown[],
  redactor: Redactor,
  customerText: string,
  orderLookup: boolean,
): { call: AiToolCall; rationale: string }[] {
  const out: { call: AiToolCall; rationale: string }[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    let restored: Record<string, unknown>;
    try {
      restored = JSON.parse(redactor.restore(JSON.stringify(item))) as Record<string, unknown>;
    } catch {
      continue;
    }
    const parsed = aiToolCallSchema.safeParse({ tool: restored['tool'], args: restored['args'] });
    if (!parsed.success) continue;
    const call = parsed.data;
    if (call.tool === 'getOrderStatus') {
      if (!orderLookup || !customerText.includes(call.args.orderId)) continue;
    }
    const key = `${call.tool}:${JSON.stringify(call.args)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rationale =
      typeof restored['rationale'] === 'string' ? restored['rationale'].slice(0, 300) : '';
    out.push({ call, rationale });
    if (out.length >= MAX_TOOL_CALLS) break;
  }
  return out;
}

export class DraftService {
  constructor(
    private readonly deps: {
      connection: Connection;
      queue: JobQueue;
      gateway: AiGateway;
      repo: AiRepository;
      settings: AiSettingsService;
      tickets: TicketsService;
      kb: KbPort;
      audit: AuditService;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  private tx<T>(fn: (tx: OutboxTx) => Promise<T>): Promise<T> {
    return runOutboxTransaction(this.deps.connection, this.deps.queue, fn, {
      now: () => this.deps.clock.now(),
    }).then((r) => r.result);
  }

  private async load(ws: WorkspaceId, ticketId: string): Promise<TicketDetailResponse | null> {
    try {
      return await this.deps.tickets.getForWorkspace(ws, ticketId);
    } catch (err) {
      if (err instanceof AppError && err.status === 404) return null;
      throw err;
    }
  }

  private async retrieve(
    ws: WorkspaceId,
    subject: string,
    text: string,
  ): Promise<{ sources: (DraftSource & { citation: KbCitation })[]; weak: boolean }> {
    try {
      const r = await this.deps.kb.retrieveForTicket(ws, { subject, text });
      const top = r.citations.slice(0, MAX_SOURCES);
      const texts = await this.deps.kb.passages(
        ws,
        top.map((c) => c.chunkId),
      );
      const sources = top.map((c, i) => ({
        n: i + 1,
        heading: [c.title, ...c.headingPath.filter((h) => h !== c.title)].join(' > '),
        text: (texts.get(c.chunkId) ?? c.snippet).slice(0, SOURCE_CHARS),
        citation: c,
      }));
      return { sources, weak: r.noConfidentMatch || sources.length === 0 };
    } catch (err) {
      // Retrieval down: no sources, so the draft can only ask a person (never a guess).
      this.deps.logger.warn({ err, workspaceId: ws }, 'kb retrieval for a draft failed');
      return { sources: [], weak: true };
    }
  }

  /** Job body: generate a draft for the ticket's latest customer message. */
  async generate(ws: WorkspaceId, p: DraftPayload, requestId?: string | null): Promise<void> {
    const settings = await this.deps.settings.effective(ws);
    if (!settings.enabled) return;
    if (p.auto && !settings.draftsEnabled) return;
    const detail = await this.load(ws, p.ticketId);
    if (!detail || detail.ticket.mergedIntoId) return;
    const t = detail.ticket;
    const thread = detail.messages.filter((m) => m.direction !== 'internal');
    const latest = [...thread].reverse().find((m) => m.direction === 'in');
    if (!latest) return;
    const now = this.deps.clock.now();

    const { sources, weak } = await this.retrieve(ws, t.subject, latest.text);
    const orderLookup = settings.toolsEnabled && (await this.deps.settings.orderToolReady(ws));
    const baseFlags: AiDraftFlag[] = t.unverifiedSender ? ['unverified_sender'] : [];

    if (weak && !settings.toolsEnabled) {
      // Nothing to ground an answer on and no tools to propose: no provider call at all.
      await this.saveDraft(ws, t.id, latest, {
        body: '',
        noConfidentAnswer: true,
        flags: ['no_confident_answer', ...baseFlags],
        sources: [],
        confidence: null,
        provider: null,
        model: null,
        grounding: {
          factualSentences: 0,
          citedSentences: 0,
          removedSentences: 0,
          citationMarkers: 0,
          validMarkers: 0,
        },
        toolCalls: [],
        now,
      });
      return;
    }

    const redactor = new Redactor(settings.piiRedaction, {
      name: t.customer.name,
      email: t.customer.email,
    });
    const recent = thread.slice(-THREAD_MESSAGES);
    const conversation = recent.map(
      (m) => `[${m.direction === 'in' ? 'customer' : 'agent'}] ${redactor.redact(m.text, 4_000)}`,
    );
    const customerText = recent
      .filter((m) => m.direction === 'in')
      .map((m) => m.text)
      .join('\n');
    const verdict = detectInjection(`${t.subject}\n${customerText}`);
    const offered = weak ? [] : sources;

    const result = await this.deps.gateway.run({
      workspaceId: ws,
      purpose: 'draft',
      ticketId: p.ticketId,
      promptVersion: DRAFT_PROMPT_VERSION,
      system: draftSystemPrompt({ toolsEnabled: settings.toolsEnabled, orderLookup }),
      user: draftUserPrompt({
        conversation,
        subject: redactor.redact(t.subject, 500),
        customer: t.customer.name ? redactor.redact(t.customer.name, 100) : null,
        sources: offered,
        toolsEnabled: settings.toolsEnabled,
        orderLookup,
      }),
      schema: draftOutputSchema,
      maxTokens: 900,
      temperature: 0.2,
      settings,
      redaction: { applied: redactor.applied, counts: redactor.counts() },
      bypassCache: p.bypassCache,
      requestId: requestId ?? null,
    });

    if (!result.ok) {
      if (result.reason === 'disabled') return;
      const status = result.reason === 'quota_exceeded' ? 'quota_exceeded' : 'unavailable';
      await this.deps.tickets.applyAiTriage(ws, p.ticketId, { aiStatus: status }, async (tx) => {
        if (status === 'unavailable' && p.auto && p.attempt < AI_RETRY_LIMIT) {
          const next = p.attempt + 1;
          tx.enqueue(
            draftJob(
              ws,
              { ...p, attempt: next },
              `ai.draft:retry:${latest.id}:${String(next)}`,
              new Date(now.getTime() + aiRetryDelayMs(p.attempt)),
            ),
          );
        }
        return Promise.resolve();
      });
      return;
    }

    const assessed = assessDraftOutput({
      out: result.data,
      sources: offered,
      weak,
      customerText,
      injectionSuspected: verdict.suspected,
      toolsEnabled: settings.toolsEnabled,
      orderLookup,
      redactor,
      baseFlags,
    });
    const { grounding } = assessed;
    await this.saveDraft(ws, t.id, latest, {
      body: assessed.body,
      noConfidentAnswer: assessed.noConfidentAnswer,
      flags: assessed.flags,
      sources: offered,
      confidence: result.data.confidence,
      provider: result.provider,
      model: result.model,
      grounding: {
        factualSentences: grounding.factualSentences,
        citedSentences: grounding.citedSentences,
        removedSentences: grounding.removedSentences,
        citationMarkers: grounding.citationMarkers,
        validMarkers: grounding.validMarkers,
      },
      toolCalls: assessed.toolCalls,
      requiresConfirmation: t.unverifiedSender,
      now,
    });
    if (result.callId) {
      await this.deps.gateway.recordCitations(ws, result.callId, {
        total: grounding.citationMarkers,
        valid: grounding.validMarkers,
      });
    }
  }

  private async saveDraft(
    ws: WorkspaceId,
    ticketId: string,
    latest: Message,
    d: {
      body: string;
      noConfidentAnswer: boolean;
      flags: AiDraftFlag[];
      sources: readonly (DraftSource & { citation: KbCitation })[];
      confidence: number | null;
      provider: AiDraftDoc['provider'];
      model: string | null;
      grounding: AiDraftDoc['grounding'];
      toolCalls: { call: AiToolCall; rationale: string }[];
      requiresConfirmation?: boolean;
      now: Date;
    },
  ): Promise<void> {
    await this.tx(async (tx) => {
      const draft = await this.deps.repo.insertDraft(
        ws,
        {
          ticketId: toObjectId(ticketId),
          sourceMessageId: toObjectId(latest.id),
          status: 'proposed',
          body: d.body,
          noConfidentAnswer: d.noConfidentAnswer,
          flags: d.flags,
          citations: d.sources.map((s) => ({
            n: s.n,
            chunkId: s.citation.chunkId,
            documentId: s.citation.documentId,
            title: s.citation.title,
            anchor: s.citation.anchor,
            snippet: s.citation.snippet,
            similarity: s.citation.similarity,
          })),
          confidence: d.confidence,
          grounding: d.grounding,
          provider: d.provider,
          model: d.model,
          promptVersion: DRAFT_PROMPT_VERSION,
          outcome: null,
          finalText: null,
          editDistance: null,
          editRatio: null,
          decidedBy: null,
          decidedAt: null,
          rejectReason: null,
          sentMessageId: null,
          createdAt: d.now,
          updatedAt: d.now,
        },
        tx.session,
      );
      const superseded = await this.deps.repo.supersedeDrafts(
        ws,
        ticketId,
        draft._id,
        d.now,
        tx.session,
      );
      for (const id of superseded) {
        tx.emit(
          'ai.draft.changed',
          {
            ticketId,
            draftId: id,
            status: 'discarded',
            noConfidentAnswer: false,
            flags: [],
          },
          SYSTEM_ACTOR,
        );
      }
      tx.emit('ai.draft.changed', draftEvent(draft), SYSTEM_ACTOR);
      const actions = await this.deps.repo.insertActions(
        ws,
        d.toolCalls.map((c, i) => ({
          ticketId: toObjectId(ticketId),
          draftId: draft._id,
          tool: c.call.tool,
          args: c.call.args,
          rationale: c.rationale,
          status: 'proposed' as const,
          requiresConfirmation: d.requiresConfirmation ?? false,
          result: null,
          error: null,
          decidedBy: null,
          decidedAt: null,
          rejectReason: null,
          executedAt: null,
          idempotencyKey: `draft:${String(draft._id)}:${String(i)}`,
          createdAt: d.now,
          updatedAt: d.now,
        })),
        tx.session,
      );
      for (const a of actions) tx.emit('ai.action.changed', actionEvent(a), SYSTEM_ACTOR);
    });
  }

  // ---------------------------------------------------------------- approval API

  async list(ws: WorkspaceId, ticketId: string): Promise<AiDraft[]> {
    return (await this.deps.repo.listDrafts(ws, ticketId, 20)).map(toDraft);
  }

  private async pending(ctx: TenantContext, ticketId: string, draftId: string) {
    const detail = await this.deps.tickets.getForWorkspace(ctx.workspaceId, ticketId);
    const draft = await this.deps.repo.findDraft(ctx.workspaceId, ticketId, draftId);
    if (!draft) throw AppError.notFound('Draft not found');
    if (draft.status !== 'proposed') {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'DRAFT_NOT_PENDING',
        'This draft was already decided',
      );
    }
    return { detail, draft };
  }

  async approve(
    ctx: TenantContext,
    ticketId: string,
    draftId: string,
    input: ApproveDraftRequest,
  ): Promise<ApproveDraftResponse> {
    const ws = ctx.workspaceId;
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    if (!userId) throw AppError.forbidden('Drafts are approved by a signed-in member');
    const { detail, draft } = await this.pending(ctx, ticketId, draftId);
    if (detail.ticket.unverifiedSender && !input.confirmUnverifiedSender) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'UNVERIFIED_SENDER_CONFIRMATION_REQUIRED',
        'The sender of this ticket is unverified; confirm explicitly to reply',
      );
    }
    const finalText = input.text ?? draft.body;
    if (finalText.trim() === '') {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'NO_CONFIDENT_ANSWER',
        'This draft has no confident answer; write the reply text',
      );
    }
    const proposed = stripCitationMarkers(draft.body);
    const sendText = stripCitationMarkers(finalText);
    const distance = editDistance(proposed, sendText);
    const outcome = distance === 0 ? ('accepted' as const) : ('edited' as const);
    const now = this.deps.clock.now();
    const claimed = await this.deps.repo.transitionDraft(ws, draftId, 'proposed', {
      status: outcome === 'accepted' ? 'approved' : 'edited',
      outcome,
      finalText,
      editDistance: distance,
      editRatio: editRatio(proposed, sendText, distance),
      decidedBy: userId,
      decidedAt: now,
      updatedAt: now,
    });
    if (!claimed) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'DRAFT_NOT_PENDING',
        'This draft was already decided',
      );
    }
    let reply: Awaited<ReturnType<TicketsService['reply']>>;
    try {
      reply = await this.deps.tickets.reply(ctx, ticketId, {
        text: sendText,
        status: input.status,
        htmlSanitized: null,
      });
    } catch (err) {
      // The reply was refused (unverified member, merged ticket, busy): the draft stays pending.
      await this.deps.repo.transitionDraft(ws, draftId, claimed.status, {
        status: 'proposed',
        outcome: null,
        finalText: null,
        editDistance: null,
        editRatio: null,
        decidedBy: null,
        decidedAt: null,
        updatedAt: this.deps.clock.now(),
      });
      throw err;
    }
    const sent = await this.tx(async (tx) => {
      const doc = await this.deps.repo.transitionDraft(
        ws,
        draftId,
        claimed.status,
        {
          status: 'sent',
          sentMessageId: toObjectId(reply.message.id),
          updatedAt: this.deps.clock.now(),
        },
        tx.session,
      );
      const final = doc ?? claimed;
      tx.emit('ai.draft.changed', draftEvent(final), sseActorOf(ctx.principal));
      return final;
    });
    await this.deps.audit.record({
      action: 'ai.draft_approved',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'ticket', id: ticketId },
      meta: {
        draftId,
        outcome,
        editRatio: claimed.editRatio,
        messageId: reply.message.id,
        unverifiedSenderConfirmed: detail.ticket.unverifiedSender,
      },
      request: ctx.meta,
    });
    return { draft: toDraft(sent), reply };
  }

  async reject(
    ctx: TenantContext,
    ticketId: string,
    draftId: string,
    reason: string,
  ): Promise<AiDraft> {
    const ws = ctx.workspaceId;
    await this.pending(ctx, ticketId, draftId);
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const now = this.deps.clock.now();
    const doc = await this.tx(async (tx) => {
      const d = await this.deps.repo.transitionDraft(
        ws,
        draftId,
        'proposed',
        {
          status: 'discarded',
          outcome: 'rejected',
          rejectReason: reason,
          decidedBy: userId,
          decidedAt: now,
          updatedAt: now,
        },
        tx.session,
      );
      if (!d) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'DRAFT_NOT_PENDING',
          'This draft was already decided',
        );
      }
      tx.emit('ai.draft.changed', draftEvent(d), sseActorOf(ctx.principal));
      return d;
    });
    await this.deps.audit.record({
      action: 'ai.draft_rejected',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'ticket', id: ticketId },
      meta: { draftId },
      request: ctx.meta,
    });
    return toDraft(doc);
  }
}
