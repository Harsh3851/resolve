import {
  hasPermission,
  type AiTriage,
  type OverrideTriageRequest,
  type TicketDetailResponse,
} from '@resolve/shared';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditService } from '../audit/service.js';
import { actorOf } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import { SYSTEM_ACTOR } from '../realtime/publisher.js';
import type { TicketsService } from '../tickets/service.js';
import type { AiGateway } from './gateway.js';
import { AI_RETRY_LIMIT, aiRetryDelayMs, draftJob, triageJob, type TriagePayload } from './jobs.js';
import { toTriage } from './mapping.js';
import { priorityCorroborated } from './policy.js';
import { Redactor } from './privacy/redact.js';
import { detectInjection, leaksCanary } from './prompts/safety.js';
import {
  normaliseCategory,
  normaliseLanguage,
  prioritySignals,
  SENTIMENT_SCORE,
  TRIAGE_PROMPT_VERSION,
  triageOutputSchema,
  triageSystemPrompt,
  triageUserPrompt,
} from './prompts/triage.js';
import {
  toObjectId,
  type AiRepository,
  type AiTriageDoc,
  type TriageOverrideDoc,
} from './repository.js';
import type { AiSettingsService } from './settings.js';
import { messageTextForModel } from './message-text.js';

/*
 * Triage (ARCHITECTURE 9.1): classify category (workspace taxonomy), priority, sentiment and
 * language with per-field confidence. Confident values are written to the ticket unless a person
 * owns the field: an agent override (endpoint) or a direct edit of the ticket since the AI last
 * wrote it (detected and recorded as an override, feedback for evals). A suspected injection
 * never changes the priority. Failures degrade to `aiStatus=unavailable|quota_exceeded`; the
 * ticket flow itself never depends on this.
 */

/**
 * Minimum confidence before a triage value is written to the ticket. Priority also needs keyword
 * corroboration to be RAISED to high/urgent and no injection signal; otherwise it stays a
 * suggestion an agent can accept (review M6).
 */
export const APPLY_CONFIDENCE = { category: 0.6, priority: 0.7, sentiment: 0.5 } as const;
const MAX_CUSTOMER_MESSAGES = 3;

type Field = 'category' | 'priority' | 'sentiment';

export class TriageService {
  constructor(
    private readonly deps: {
      gateway: AiGateway;
      repo: AiRepository;
      settings: AiSettingsService;
      tickets: TicketsService;
      queue: JobQueue;
      audit: AuditService;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  /** Job body: triage one ticket. Returns quietly when AI is off or the ticket is gone. */
  async run(ws: WorkspaceId, p: TriagePayload, requestId?: string | null): Promise<void> {
    const settings = await this.deps.settings.effective(ws);
    if (!settings.enabled) return;
    if (p.auto && !settings.autoTriage) {
      if (settings.draftsEnabled) {
        await this.deps.queue.enqueue(
          draftJob(
            ws,
            { ticketId: p.ticketId, auto: true, bypassCache: false, attempt: 1, slice: p.slice },
            `ai.draft:auto:${p.messageId ?? p.ticketId}`,
          ),
        );
      }
      return;
    }
    const detail = await this.load(ws, p.ticketId);
    if (!detail || detail.ticket.mergedIntoId) return;
    const t = detail.ticket;
    const customer = detail.messages
      .filter((m) => m.direction === 'in')
      .slice(-MAX_CUSTOMER_MESSAGES);
    const redactor = new Redactor(settings.piiRedaction, {
      name: t.customer.name,
      email: t.customer.email,
    });
    const subject = redactor.redact(t.subject, 500);
    // A message that is only files reads as a note naming them (ADR-0023), never as nothing.
    const texts = customer.map(messageTextForModel);
    const messages = texts.map((text) => redactor.redact(text, 4_000));
    const raw = [t.subject, ...texts].join('\n');
    const verdict = detectInjection(raw);
    const signals = prioritySignals(raw);

    const result = await this.deps.gateway.run({
      workspaceId: ws,
      purpose: 'triage',
      ticketId: p.ticketId,
      promptVersion: TRIAGE_PROMPT_VERSION,
      system: triageSystemPrompt(settings.categories, settings.priorityRubric),
      user: triageUserPrompt({
        categories: settings.categories,
        subject,
        messages,
        signals,
      }),
      schema: triageOutputSchema(),
      maxTokens: 400,
      temperature: 0,
      settings,
      redaction: { applied: redactor.applied, counts: redactor.counts() },
      slice: p.slice,
      requestId: requestId ?? null,
    });

    if (!result.ok) {
      if (result.reason === 'disabled') return;
      const status = result.reason === 'quota_exceeded' ? 'quota_exceeded' : 'unavailable';
      await this.deps.tickets.applyAiTriage(ws, p.ticketId, { aiStatus: status }, async (tx) => {
        if (status === 'unavailable' && p.attempt < AI_RETRY_LIMIT) {
          const next = p.attempt + 1;
          tx.enqueue(
            triageJob(
              ws,
              { ...p, attempt: next },
              `ai.triage:retry:${p.messageId ?? p.ticketId}:${String(next)}`,
              new Date(this.deps.clock.now().getTime() + aiRetryDelayMs(p.attempt)),
            ),
          );
        }
        return Promise.resolve();
      });
      return;
    }

    const out = result.data;
    const category = normaliseCategory(out.category, settings.categories);
    const language = normaliseLanguage(out.language);
    const leaked = leaksCanary(JSON.stringify(out));
    const summary = leaked ? '' : redactor.restore(out.summary);
    const previous = await this.deps.repo.findTriage(ws, p.ticketId);
    const now = this.deps.clock.now();

    // A ticket value that differs from what the AI last wrote was set by a person.
    const newOverrides: TriageOverrideDoc[] = [];
    const current = { category: t.category, priority: t.priority, sentiment: t.sentiment };
    if (previous) {
      for (const field of ['category', 'priority', 'sentiment'] as const) {
        const wrote = previous.applied[field];
        const aiValue = previous.appliedValues[field];
        if (wrote && current[field] !== aiValue) {
          newOverrides.push({
            field,
            aiValue: aiValue === null ? null : String(aiValue),
            value: current[field] === null ? null : String(current[field]),
            by: null,
            source: 'ticket_edit',
            at: now,
          });
        }
      }
    }
    const owned = (field: Field) =>
      newOverrides.some((o) => o.field === field) ||
      (previous?.overrides.some((o) => o.field === field) ?? false) ||
      // First triage: a category or a non-default priority already on the ticket was chosen by
      // whoever created it.
      (!previous && field === 'category' && t.category !== null) ||
      (!previous && field === 'priority' && t.priority !== 'normal');

    const applyCategory =
      category !== null &&
      out.confidence.category >= APPLY_CONFIDENCE.category &&
      !owned('category');
    // Layered: the rule detector OR the model's own injection verdict blocks any priority change.
    const injection = verdict.suspected || out.injection;
    const applyPriority =
      out.confidence.priority >= APPLY_CONFIDENCE.priority &&
      !owned('priority') &&
      !injection &&
      priorityCorroborated(out.priority, signals);
    const applySentiment =
      out.confidence.sentiment >= APPLY_CONFIDENCE.sentiment && !owned('sentiment');
    const sentimentScore = SENTIMENT_SCORE[out.sentiment];
    // Low confidence: the field is left for a person (abstention), and the record says so.
    const abstained = (['category', 'priority', 'sentiment'] as const).filter(
      (f) =>
        out.confidence[f] < APPLY_CONFIDENCE[f] ||
        (f === 'priority' && !owned('priority') && !applyPriority),
    );

    const applied = {
      category: applyCategory || ((previous?.applied.category ?? false) && !owned('category')),
      priority: applyPriority || ((previous?.applied.priority ?? false) && !owned('priority')),
      sentiment: applySentiment || ((previous?.applied.sentiment ?? false) && !owned('sentiment')),
    };
    const appliedValues = {
      category: applyCategory ? category : (previous?.appliedValues.category ?? null),
      priority: applyPriority ? out.priority : (previous?.appliedValues.priority ?? null),
      sentiment: applySentiment ? sentimentScore : (previous?.appliedValues.sentiment ?? null),
    };

    const settingsDrafts = settings.draftsEnabled;
    await this.deps.tickets.applyAiTriage(
      ws,
      p.ticketId,
      {
        aiStatus: 'triaged',
        ...(applyCategory ? { category } : {}),
        ...(applyPriority ? { priority: out.priority } : {}),
        ...(applySentiment ? { sentiment: sentimentScore } : {}),
      },
      async (tx) => {
        await this.deps.repo.saveTriage(
          ws,
          {
            ticketId: toObjectId(p.ticketId),
            category,
            priority: out.priority,
            sentiment: out.sentiment,
            language,
            summary,
            confidence: out.confidence,
            applied,
            abstained,
            appliedValues,
            provider: result.provider,
            model: result.model,
            promptVersion: TRIAGE_PROMPT_VERSION,
            injectionSuspected: injection || leaked,
            newOverrides,
            updatedAt: now,
          },
          tx.session,
        );
        tx.emit(
          'ai.triage.completed',
          {
            ticketId: p.ticketId,
            category,
            priority: out.priority,
            sentiment: out.sentiment,
            language,
          },
          SYSTEM_ACTOR,
        );
        if (p.auto && settingsDrafts) {
          tx.enqueue(
            draftJob(
              ws,
              { ticketId: p.ticketId, auto: true, bypassCache: false, attempt: 1, slice: p.slice },
              `ai.draft:auto:${p.messageId ?? p.ticketId}:${String(p.attempt)}`,
            ),
          );
        }
      },
    );
  }

  private async load(ws: WorkspaceId, ticketId: string): Promise<TicketDetailResponse | null> {
    try {
      return await this.deps.tickets.getForWorkspace(ws, ticketId);
    } catch (err) {
      if (err instanceof AppError && err.status === 404) return null;
      throw err;
    }
  }

  async get(ws: WorkspaceId, ticketId: string): Promise<AiTriage | null> {
    const doc = await this.deps.repo.findTriage(ws, ticketId);
    return doc ? toTriage(doc) : null;
  }

  /** Agent correction: recorded as feedback; category/priority applied as the agent. */
  async override(
    ctx: TenantContext,
    ticketId: string,
    input: OverrideTriageRequest,
  ): Promise<AiTriage> {
    const ws = ctx.workspaceId;
    await this.deps.tickets.getForWorkspace(ws, ticketId); // 404 for unknown/foreign tickets
    const triage = await this.deps.repo.findTriage(ws, ticketId);
    if (!triage) throw new AppError(409, 'CONFLICT', 'The ticket has not been triaged yet');
    const now = this.deps.clock.now();
    const by = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const aiValueOf = (f: keyof OverrideTriageRequest): string | null => {
      const v: string | null = triage[f];
      return v;
    };
    const overrides: TriageOverrideDoc[] = (
      ['category', 'priority', 'sentiment', 'language'] as const
    )
      .filter((f) => input[f] !== undefined)
      .map((f) => ({
        field: f,
        aiValue: aiValueOf(f),
        value: input[f] === null ? null : String(input[f]),
        by,
        source: 'agent' as const,
        at: now,
      }));
    const update: { category?: string | null; priority?: AiTriageDoc['priority'] } = {};
    if (input.category !== undefined) update.category = input.category;
    if (input.priority !== undefined) update.priority = input.priority;
    if (Object.keys(update).length > 0) {
      if (!ctx.role || !hasPermission(ctx.role, 'tickets.update')) throw AppError.forbidden();
      await this.deps.tickets.update(ctx, ticketId, update);
    }
    if (input.sentiment !== undefined) {
      const fresh = await this.deps.tickets.getForWorkspace(ws, ticketId);
      await this.deps.tickets.applyAiTriage(ws, ticketId, {
        aiStatus: fresh.ticket.aiStatus ?? 'triaged',
        sentiment: SENTIMENT_SCORE[input.sentiment],
      });
    }
    const applied = {
      category: triage.applied.category && input.category === undefined,
      priority: triage.applied.priority && input.priority === undefined,
      sentiment: triage.applied.sentiment && input.sentiment === undefined,
    };
    const saved = await this.deps.repo.recordOverrides(ws, ticketId, { applied }, overrides, now);
    await this.deps.audit.record({
      action: 'ai.triage_overridden',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'ticket', id: ticketId },
      meta: { fields: overrides.map((o) => o.field) },
      request: ctx.meta,
    });
    if (!saved) throw AppError.notFound('Ticket not found');
    return toTriage(saved);
  }
}
