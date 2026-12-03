import type {
  AnalyticsDay,
  AnalyticsSettings,
  AnalyticsSummary,
  CsatSurvey,
  SubmitCsatRequest,
} from '@resolve/shared';
import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { PermanentJobError, type JobQueue, type JobSpec } from '../../infra/jobs/queue.js';
import { MailQuotaError } from '../../infra/mail/guarded-mailer.js';
import type { Mailer, MailThreading } from '../../infra/mail/mailer.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import {
  type AnalyticsAiChatDayDoc,
  DURATION_BUCKETS_SEC,
  integrationsModels,
  type AnalyticsDayDoc,
  type AnalyticsSettingsDoc,
  type DurationAggDoc,
} from '../../infra/mongo/models/integrations.js';
import { ticketingModels, type TicketDoc } from '../../infra/mongo/models/ticketing.js';
import { runOutboxTransaction, type EventDoc } from '../../infra/mongo/outbox.js';
import { op } from '../../infra/mongo/trusted.js';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import { actorOf, type AuditService } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { newCsatNonce, signCsatToken, verifyCsatToken } from './csat-token.js';
import { csvRow } from './csv.js';
import { rollupDay } from './rollup.js';
import { daysBetween, localDay, localDayRange, previousDay } from './time.js';

export const ANALYTICS_ROLLUP_JOB = 'analytics.rollup';
export const ANALYTICS_SCHEDULE_JOB = 'analytics.schedule';
export const CSAT_REQUEST_JOB = 'csat.request';

/** How often the scheduler rolls up workspaces with recent activity. */
export const ROLLUP_INTERVAL_MS = 15 * 60_000;
/** CSAT links stay valid this long. */
export const CSAT_LINK_TTL_MS = 14 * 86_400_000;
/** Days recomputed after a time-zone change. */
const REBUILD_DAYS_ON_TZ_CHANGE = 90;

const DEFAULT_SETTINGS = { timezone: 'UTC', csatEnabled: true } as const;

export interface AnalyticsServiceDeps {
  connection: Connection;
  queue: JobQueue;
  mailer: Mailer;
  workspaces: WorkspacesService;
  audit: AuditService;
  clock: Clock;
  logger: Logger;
  /** Web app origin for CSAT links (`<appBaseUrl>/csat#token=...`). */
  appBaseUrl: string;
  /** Current CSAT link key first, then the previous one during a secret rotation (L3). */
  csatKeys: readonly Buffer[];
  /** Rebuild rate limit (Phase 6 review M1). */
  quotas: QuotaStore;
  /**
   * Threads the survey into the ticket's conversation (In-Reply-To/References, plus-addressed
   * Reply-To), so a customer who answers the survey mail reaches the ticket, not the bare inbox.
   */
  threading?: (workspaceId: string, ticketId: string) => Promise<MailThreading | null>;
}

/** Days one rollup job recomputes before it hands the rest of a range to a follow-up job. */
export const ROLLUP_CHUNK_DAYS = 31;
/** Manual rebuilds per workspace per hour (Phase 6 review M1). */
export const REBUILDS_PER_HOUR = 3;

const round = (n: number, digits = 4) => Math.round(n * 10 ** digits) / 10 ** digits;

function durationStats(a: Pick<DurationAggDoc, 'count' | 'sumSec' | 'medianSec' | 'p90Sec'>) {
  return {
    count: a.count,
    meanSec: a.count > 0 ? round(a.sumSec / a.count, 1) : null,
    medianSec: a.medianSec,
    p90Sec: a.p90Sec,
  };
}

/** Approximate percentile from merged histograms (bucket upper bound; open last bucket: lower). */
function histPercentile(hist: readonly number[], p: number): number | null {
  const total = hist.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil(p * total));
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i] ?? 0;
    if (seen >= rank) {
      const bound = DURATION_BUCKETS_SEC[i] ?? Number.POSITIVE_INFINITY;
      return Number.isFinite(bound) ? bound : (DURATION_BUCKETS_SEC[i - 1] ?? null);
    }
  }
  return null;
}

function mergeDurations(list: readonly DurationAggDoc[]) {
  const hist = DURATION_BUCKETS_SEC.map(() => 0);
  let count = 0;
  let sum = 0;
  for (const d of list) {
    count += d.count;
    sum += d.sumSec;
    d.hist.forEach((n, i) => {
      hist[i] = (hist[i] ?? 0) + n;
    });
  }
  return {
    count,
    meanSec: count > 0 ? round(sum / count, 1) : null,
    medianSec: list.length === 1 ? (list[0]?.medianSec ?? null) : histPercentile(hist, 0.5),
    p90Sec: list.length === 1 ? (list[0]?.p90Sec ?? null) : histPercentile(hist, 0.9),
  };
}

const EMPTY_AI_CHAT: AnalyticsAiChatDayDoc = {
  started: 0,
  answeredTurns: 0,
  resolved: { confirmed: 0, assumed: 0 },
  reopenedAfterAi: 0,
  handedOver: { total: 0, byReason: {} },
  handoverByGate: {},
  feedback: { helpful: 0, notHelpful: 0 },
  answerLatency: { count: 0, sumSec: 0, medianSec: null, p90Sec: null, hist: [] },
};

function aiChatDay(d: AnalyticsAiChatDayDoc | undefined) {
  const c = d ?? EMPTY_AI_CHAT;
  return {
    started: c.started,
    answeredTurns: c.answeredTurns,
    resolved: { ...c.resolved },
    reopenedAfterAi: c.reopenedAfterAi,
    handedOver: { total: c.handedOver.total, byReason: { ...c.handedOver.byReason } },
    handoverByGate: { ...c.handoverByGate },
    feedback: { ...c.feedback },
    answerLatency: durationStats(c.answerLatency),
  };
}

/**
 * AI-first chat over a range (ADR-0019 section 7). Ended = AI resolutions + handovers in the
 * range; reopens are subtracted from confirmed resolutions; assumed ones are separate.
 */
function aiChatSummary(days: readonly AnalyticsAiChatDayDoc[]) {
  const sum = (f: (d: AnalyticsAiChatDayDoc) => number) => days.reduce((a, d) => a + f(d), 0);
  const merge = (f: (d: AnalyticsAiChatDayDoc) => Record<string, number>) => {
    const out: Record<string, number> = {};
    for (const d of days) for (const [k, v] of Object.entries(f(d))) out[k] = (out[k] ?? 0) + v;
    return out;
  };
  const confirmed = sum((d) => d.resolved.confirmed);
  const assumed = sum((d) => d.resolved.assumed);
  const reopened = sum((d) => d.reopenedAfterAi);
  const handed = sum((d) => d.handedOver.total);
  const helpful = sum((d) => d.feedback.helpful);
  const notHelpful = sum((d) => d.feedback.notHelpful);
  const ended = confirmed + assumed + handed;
  return {
    started: sum((d) => d.started),
    answeredTurns: sum((d) => d.answeredTurns),
    resolved: { confirmed, assumed },
    reopenedAfterAi: reopened,
    handedOver: { total: handed, byReason: merge((d) => d.handedOver.byReason) },
    handoverByGate: merge((d) => d.handoverByGate),
    feedback: { helpful, notHelpful },
    answerLatency: mergeDurations(
      days.map((d) => d.answerLatency).filter((l) => l.count > 0 && l.hist.length > 0),
    ),
    resolutionRateConfirmed: rate(Math.max(0, confirmed - reopened), ended),
    resolutionRateAssumed: rate(assumed, ended),
    handoverRate: rate(handed, ended),
    helpfulness: rate(helpful, helpful + notHelpful),
  };
}

function toDay(d: AnalyticsDayDoc): AnalyticsDay {
  return {
    day: d.day,
    timezone: d.timezone,
    created: d.created,
    resolution: durationStats(d.resolution),
    firstResponse: durationStats(d.firstResponse),
    backlogEnd: d.backlogEnd,
    sla: d.sla,
    ai: {
      resolved: d.ai.resolved,
      aiHandled: d.ai.aiHandled,
      triaged: d.ai.triaged,
      overridden: d.ai.overridden,
      drafts: {
        accepted: d.ai.drafts.accepted,
        edited: d.ai.drafts.edited,
        rejected: d.ai.drafts.rejected,
        meanEditRatio:
          d.ai.drafts.edited > 0 ? round(d.ai.drafts.editRatioSum / d.ai.drafts.edited) : null,
      },
    },
    csat: {
      responses: d.csat.responses,
      average: d.csat.responses > 0 ? round(d.csat.sum / d.csat.responses, 2) : null,
      distribution: d.csat.distribution,
    },
    aiChat: aiChatDay(d.aiChat),
    computedAt: d.computedAt.toISOString(),
  };
}

const rate = (num: number, den: number) => (den > 0 ? round(num / den) : null);

/**
 * Analytics (ARCHITECTURE 11): per-workspace settings, the rollup job, range reads, CSV export
 * and the CSAT survey (request mail, public read and single-use submit).
 */
export class AnalyticsService {
  constructor(private readonly deps: AnalyticsServiceDeps) {}

  private models() {
    return integrationsModels(this.deps.connection);
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  // ---------------------------------------------------------------- settings

  async settings(workspaceId: string): Promise<AnalyticsSettings> {
    const doc = await this.models()
      .analyticsSettings.findOne({ workspaceId })
      .lean<AnalyticsSettingsDoc>()
      .exec();
    return doc ? { timezone: doc.timezone, csatEnabled: doc.csatEnabled } : { ...DEFAULT_SETTINGS };
  }

  async updateSettings(
    ctx: TenantContext,
    patch: Partial<AnalyticsSettings>,
  ): Promise<AnalyticsSettings> {
    const ws = ctx.workspaceId;
    const before = await this.settings(ws);
    const next = { ...before, ...patch };
    const now = this.now();
    await this.models()
      .analyticsSettings.updateOne(
        { workspaceId: ws },
        { $set: { timezone: next.timezone, csatEnabled: next.csatEnabled, updatedAt: now } },
        { upsert: true },
      )
      .exec();
    if (next.timezone !== before.timezone) {
      // Days are counted in the new zone from now on: recompute recent history and drop days
      // stored under the old zone that fall outside the rebuilt range.
      const to = localDay(now, next.timezone);
      let from = to;
      for (let i = 1; i < REBUILD_DAYS_ON_TZ_CHANGE; i++) from = previousDay(from);
      await this.models().analyticsDays.deleteMany({ workspaceId: ws }).exec();
      await this.enqueueRollup(ws, { from, to }, `tz:${String(now.getTime())}`);
    }
    await this.deps.audit.record({
      action: 'analytics.settings_updated',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'workspace', id: ws },
      meta: { fields: Object.keys(patch) },
      request: ctx.meta,
    });
    return next;
  }

  // ---------------------------------------------------------------- rollups (jobs)

  async enqueueRollup(
    workspaceId: string,
    range: { from: string; to: string } | null,
    key: string,
  ): Promise<void> {
    await this.deps.queue.enqueue({
      type: ANALYTICS_ROLLUP_JOB,
      workspaceId,
      payload: range ? { from: range.from, to: range.to, rebuild: true } : {},
      priorityClass: 'bulk',
      maxAttempts: 5,
      idempotencyKey: `an:roll:${workspaceId}:${key}`,
    });
  }

  /** `analytics.rollup`: recomputes the given days (default: yesterday and today, local). */
  async rollup(workspaceId: string, payload: Record<string, unknown>): Promise<number> {
    const { timezone } = await this.settings(workspaceId);
    const now = this.now();
    const today = localDay(now, timezone);
    const from = typeof payload['from'] === 'string' ? payload['from'] : previousDay(today);
    const to = typeof payload['to'] === 'string' ? payload['to'] : today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      throw new PermanentJobError('invalid analytics.rollup range');
    }
    const all = daysBetween(from, to > today ? today : to);
    // Long ranges run in chunks of 31 days, each its own job, so one rebuild never holds a
    // worker for minutes (Phase 6 review M1).
    const days = all.slice(0, ROLLUP_CHUNK_DAYS);
    for (const day of days) await rollupDay(this.deps.connection, workspaceId, day, timezone, now);
    const rest = all[ROLLUP_CHUNK_DAYS];
    if (rest) {
      await this.enqueueRollup(
        workspaceId,
        { from: rest, to },
        `cont:${rest}:${to}:${String(now.getTime())}`,
      );
    }
    return days.length;
  }

  /** A rebuild (or its follow-up chunks) is queued or running for this workspace. */
  private async rebuildInFlight(workspaceId: string): Promise<boolean> {
    const n = await this.deps.queue.model
      .countDocuments({
        workspaceId,
        type: ANALYTICS_ROLLUP_JOB,
        'payload.rebuild': true,
        status: op({ $in: ['queued', 'running'] }),
      })
      .exec();
    return n > 0;
  }

  /** One rebuild in flight per workspace and at most 3 an hour (Phase 6 review M1). */
  async rebuild(ctx: TenantContext, range: { from: string; to: string }): Promise<void> {
    const ws = ctx.workspaceId;
    if (await this.rebuildInFlight(ws)) {
      throw new AppError(409, 'CONFLICT', 'A rebuild is already running for this workspace');
    }
    const now = this.now();
    if (
      !(await this.deps.quotas.reserve(
        `an:rebuild:${ws}`,
        3_600_000,
        REBUILDS_PER_HOUR,
        now.getTime(),
      ))
    ) {
      throw new AppError(
        429,
        'RATE_LIMITED',
        `At most ${String(REBUILDS_PER_HOUR)} rebuilds an hour`,
      );
    }
    await this.enqueueRollup(
      ws,
      range,
      `rebuild:${range.from}:${range.to}:${String(now.getTime())}`,
    );
  }

  // ---------------------------------------------------------------- reads

  async days(
    ctx: TenantContext,
    q: { from: string; to: string; cursor?: string | undefined; limit: number },
  ): Promise<{ days: AnalyticsDay[]; nextCursor: string | null }> {
    const lower = q.cursor && q.cursor > q.from ? q.cursor : q.from;
    const docs = await this.models()
      .analyticsDays.find({
        workspaceId: ctx.workspaceId,
        day: q.cursor ? op({ $gt: lower, $lte: q.to }) : op({ $gte: lower, $lte: q.to }),
      })
      .sort({ day: 1 })
      .limit(q.limit + 1)
      .lean<AnalyticsDayDoc[]>()
      .exec();
    const page = docs.slice(0, q.limit);
    return {
      days: page.map(toDay),
      nextCursor: docs.length > q.limit ? (page.at(-1)?.day ?? null) : null,
    };
  }

  private async allDays(workspaceId: string, from: string, to: string): Promise<AnalyticsDayDoc[]> {
    return this.models()
      .analyticsDays.find({ workspaceId, day: op({ $gte: from, $lte: to }) })
      .sort({ day: 1 })
      .limit(400)
      .lean<AnalyticsDayDoc[]>()
      .exec();
  }

  async summary(ctx: TenantContext, q: { from: string; to: string }): Promise<AnalyticsSummary> {
    const { timezone } = await this.settings(ctx.workspaceId);
    const docs = await this.allDays(ctx.workspaceId, q.from, q.to);
    const sum = (f: (d: AnalyticsDayDoc) => number) => docs.reduce((a, d) => a + f(d), 0);
    const merge = (f: (d: AnalyticsDayDoc) => Record<string, number>) => {
      const out: Record<string, number> = {};
      for (const d of docs) for (const [k, v] of Object.entries(f(d))) out[k] = (out[k] ?? 0) + v;
      return out;
    };
    const frMet = sum((d) => d.sla.firstResponse.met);
    const frBreached = sum((d) => d.sla.firstResponse.breached);
    const resMet = sum((d) => d.sla.resolution.met);
    const resBreached = sum((d) => d.sla.resolution.breached);
    const edited = sum((d) => d.ai.drafts.edited);
    const csatResponses = sum((d) => d.csat.responses);
    const distribution = [0, 1, 2, 3, 4].map((i) => sum((d) => d.csat.distribution[i] ?? 0));
    return {
      from: q.from,
      to: q.to,
      timezone,
      created: sum((d) => d.created.total),
      createdByChannel: merge((d) => d.created.byChannel),
      createdByPriority: merge((d) => d.created.byPriority),
      resolution: mergeDurations(docs.map((d) => d.resolution)),
      firstResponse: mergeDurations(docs.map((d) => d.firstResponse)),
      // Backlog at the end of the range (the last day with data).
      backlogEnd: docs.at(-1)?.backlogEnd.total ?? 0,
      slaAttainment: {
        firstResponse: rate(frMet, frMet + frBreached),
        resolution: rate(resMet, resMet + resBreached),
        breaches: frBreached + resBreached,
      },
      aiHandledShare: rate(
        sum((d) => d.ai.aiHandled),
        sum((d) => d.ai.resolved),
      ),
      triageOverrideRate: rate(
        sum((d) => d.ai.overridden),
        sum((d) => d.ai.triaged),
      ),
      drafts: {
        accepted: sum((d) => d.ai.drafts.accepted),
        edited,
        rejected: sum((d) => d.ai.drafts.rejected),
        meanEditRatio: edited > 0 ? round(sum((d) => d.ai.drafts.editRatioSum) / edited) : null,
      },
      csat: {
        responses: csatResponses,
        average: csatResponses > 0 ? round(sum((d) => d.csat.sum) / csatResponses, 2) : null,
        distribution,
      },
      aiChat: aiChatSummary(docs.map((d) => d.aiChat ?? EMPTY_AI_CHAT)),
    };
  }

  async daysCsv(ctx: TenantContext, q: { from: string; to: string }): Promise<string> {
    const docs = (await this.allDays(ctx.workspaceId, q.from, q.to)).map(toDay);
    let out = csvRow([
      'day',
      'timezone',
      'created',
      'resolved',
      'resolution_median_sec',
      'resolution_p90_sec',
      'first_response_median_sec',
      'first_response_p90_sec',
      'backlog_end',
      'sla_first_response_met',
      'sla_first_response_breached',
      'sla_resolution_met',
      'sla_resolution_breached',
      'ai_handled',
      'triaged',
      'triage_overridden',
      'drafts_accepted',
      'drafts_edited',
      'drafts_rejected',
      'drafts_mean_edit_ratio',
      'csat_responses',
      'csat_average',
    ]);
    for (const d of docs) {
      out += csvRow([
        d.day,
        d.timezone,
        d.created.total,
        d.ai.resolved,
        d.resolution.medianSec,
        d.resolution.p90Sec,
        d.firstResponse.medianSec,
        d.firstResponse.p90Sec,
        d.backlogEnd.total,
        d.sla.firstResponse.met,
        d.sla.firstResponse.breached,
        d.sla.resolution.met,
        d.sla.resolution.breached,
        d.ai.aiHandled,
        d.ai.triaged,
        d.ai.overridden,
        d.ai.drafts.accepted,
        d.ai.drafts.edited,
        d.ai.drafts.rejected,
        d.ai.drafts.meanEditRatio,
        d.csat.responses,
        d.csat.average,
      ]);
    }
    return out;
  }

  /** CSAT responses of a local date range (comments are customer-written: CSV-escaped). */
  async csatCsv(ctx: TenantContext, q: { from: string; to: string }): Promise<string> {
    const { timezone } = await this.settings(ctx.workspaceId);
    const start = localDayRange(q.from, timezone).start;
    const end = localDayRange(q.to, timezone).end;
    const rows = await ticketingModels(this.deps.connection)
      .tickets.find({
        workspaceId: ctx.workspaceId,
        'csat.at': op({ $gte: start, $lt: end }),
        // Deleted tickets (the trash) leave exports too.
        deletedAt: null,
      })
      .select({ number: 1, subject: 1, csat: 1 })
      .sort({ 'csat.at': 1 })
      .limit(10_000)
      .lean<Pick<TicketDoc, 'number' | 'subject' | 'csat'>[]>()
      .exec();
    let out = csvRow(['rated_at', 'day', 'ticket', 'subject', 'rating', 'comment']);
    for (const r of rows) {
      if (!r.csat) continue;
      out += csvRow([
        r.csat.at.toISOString(),
        localDay(r.csat.at, timezone),
        r.number,
        r.subject,
        r.csat.score,
        r.csat.comment,
      ]);
    }
    return out;
  }

  // ---------------------------------------------------------------- CSAT

  /** Outbox hook: an email ticket that became resolved gets a (deduplicated) survey job. */
  static csatJobs(workspaceId: string, events: readonly EventDoc[]): JobSpec[] {
    const jobs: JobSpec[] = [];
    for (const e of events) {
      if (e.type !== 'ticket.updated') continue;
      const data = e.data as {
        ticket?: { id?: string; status?: string; channel?: string };
        changes?: string[];
      };
      const t = data.ticket;
      if (!t?.id || t.status !== 'resolved' || t.channel !== 'email') continue;
      if (!data.changes?.includes('status')) continue;
      jobs.push({
        type: CSAT_REQUEST_JOB,
        workspaceId,
        payload: { ticketId: t.id },
        priorityClass: 'bulk',
        maxAttempts: 5,
        // Delayed a little so an accidental resolve that is undone does not send a survey.
        runAt: new Date(new Date(e.createdAt).getTime() + 60_000),
        idempotencyKey: `csat:req:${t.id}`,
      });
    }
    return jobs;
  }

  /** `csat.request`: emails the survey if the workspace wants it and the ticket qualifies. */
  async sendSurvey(workspaceId: string, ticketId: string): Promise<'sent' | 'skipped'> {
    if (!mongoose.isValidObjectId(ticketId)) throw new PermanentJobError('invalid ticket id');
    const settings = await this.settings(workspaceId);
    if (!settings.csatEnabled) return 'skipped';
    const m = ticketingModels(this.deps.connection);
    const t = await m.tickets
      .findOne({
        workspaceId,
        _id: op({ $eq: new mongoose.Types.ObjectId(ticketId) }),
        deletedAt: null,
      })
      .lean<TicketDoc>()
      .exec();
    if (t?.status !== 'resolved' || t.channel !== 'email' || t.csat || t.csatRequest) {
      return 'skipped';
    }
    // Only customers who wrote in themselves (authenticated mail) get a survey: no unsolicited
    // mail to an address someone else typed in or spoofed (Phase 3 review H2/RH1).
    const customer = await m.customers
      .findOne({ workspaceId, email: t.customer.email })
      .lean<{ firstInboundAt: Date | null }>()
      .exec();
    if (!customer?.firstInboundAt) return 'skipped';
    const now = this.now();
    const nonce = newCsatNonce();
    const expiresAt = new Date(now.getTime() + CSAT_LINK_TTL_MS);
    const claimed = await m.tickets
      .updateOne(
        { workspaceId, _id: t._id, csatRequest: null, csat: null, deletedAt: null },
        { $set: { csatRequest: { nonce, sentAt: now, expiresAt } } },
      )
      .exec();
    if (claimed.modifiedCount === 0) return 'skipped';
    const token = signCsatToken(this.deps.csatKeys[0] ?? Buffer.alloc(32), {
      w: workspaceId,
      t: ticketId,
      n: nonce,
      e: Math.floor(expiresAt.getTime() / 1000),
    });
    const base = `${this.deps.appBaseUrl.replace(/\/$/, '')}/csat#token=${token}`;
    const links = [5, 4, 3, 2, 1].map((r) => ({ r, url: `${base}&rating=${String(r)}` }));
    const label: Record<number, string> = { 5: 'Great', 4: 'Good', 3: 'Okay', 2: 'Poor', 1: 'Bad' };
    try {
      const threading = (await this.deps.threading?.(workspaceId, ticketId)) ?? undefined;
      await this.deps.mailer.send({
        to: t.customer.email,
        tag: 'csat_request',
        subject: `How did we do? [#${String(t.number)}]`,
        text: [
          `Your request "${t.subject}" was resolved. How satisfied are you with the help you got?`,
          '',
          ...links.map((l) => `${label[l.r] ?? ''} (${String(l.r)}/5): ${l.url}`),
          '',
          'Each link works once and expires in 14 days.',
        ].join('\n'),
        html: `<p>Your request was resolved. How satisfied are you with the help you got?</p><p>${links
          .map((l) => `<a href="${l.url}">${label[l.r] ?? ''} (${String(l.r)}/5)</a>`)
          .join(' &middot; ')}</p><p>Each link works once and expires in 14 days.</p>`,
        workspaceId,
        unsolicited: false,
        fromName: 'Support via Resolve',
        ...(threading ? { threading } : {}),
      });
    } catch (err) {
      // Not sent: release the claim so a retry (or a later resolve) can try again.
      await m.tickets
        .updateOne(
          { workspaceId, _id: t._id, 'csatRequest.nonce': nonce },
          { $set: { csatRequest: null } },
        )
        .exec();
      if (err instanceof MailQuotaError) return 'skipped';
      throw err;
    }
    return 'sent';
  }

  /** Resolves a token to its ticket in the token's workspace; null for anything invalid. */
  private async lookup<T>(
    token: string,
    fn: (workspaceId: string, ticket: TicketDoc) => Promise<T>,
  ): Promise<T | null> {
    const p = this.deps.csatKeys
      .map((k) => verifyCsatToken(k, token, this.now().getTime()))
      .find((x) => x !== null);
    if (!p) return null;
    // The workspace id comes from a verified HMAC, so entering its scope is safe.
    return runInTenant({ workspaceId: toWorkspaceId(p.w) }, async () => {
      const t = await ticketingModels(this.deps.connection)
        .tickets.findOne({
          workspaceId: p.w,
          _id: op({ $eq: new mongoose.Types.ObjectId(p.t) }),
          // A survey link of a deleted ticket stops working (it may be an erasure request).
          deletedAt: null,
        })
        .lean<TicketDoc>()
        .exec();
      if (t?.csatRequest?.nonce !== p.n) return null;
      return fn(p.w, t);
    });
  }

  async survey(token: string): Promise<CsatSurvey> {
    const out = await this.lookup(token, async (ws, t) => {
      const contacts = await this.deps.workspaces.ownerContacts(ws);
      return {
        workspaceName: contacts?.name ?? 'Support',
        ticketNumber: t.number,
        subject: t.subject,
        submitted: Boolean(t.csat),
        expiresAt: (t.csatRequest?.expiresAt ?? this.now()).toISOString(),
      };
    });
    if (!out) throw AppError.notFound();
    return out;
  }

  async submit(token: string, input: SubmitCsatRequest): Promise<void> {
    const out = await this.lookup(token, async (ws, t) => {
      if (t.csat) return 'used' as const;
      const now = this.now();
      const comment = input.comment?.trim() ? input.comment.trim() : null;
      const res = await runOutboxTransaction(
        this.deps.connection,
        this.deps.queue,
        async (tx) => {
          const r = await ticketingModels(this.deps.connection)
            .tickets.updateOne(
              {
                workspaceId: ws,
                _id: t._id,
                csat: null,
                'csatRequest.nonce': t.csatRequest?.nonce,
                deletedAt: null,
              },
              { $set: { csat: { score: input.rating, comment, at: now }, updatedAt: now } },
              { session: tx.session },
            )
            .exec();
          if (r.modifiedCount === 0) return false;
          tx.emit(
            'csat.received',
            {
              ticketId: String(t._id),
              number: t.number,
              rating: input.rating,
              hasComment: comment !== null,
            },
            { type: 'system', id: null },
          );
          return true;
        },
        { now: () => now },
      );
      return res.result ? ('ok' as const) : ('used' as const);
    });
    if (!out) throw AppError.notFound();
    if (out === 'used') throw new AppError(409, 'CONFLICT', 'This survey link was already used');
  }
}
