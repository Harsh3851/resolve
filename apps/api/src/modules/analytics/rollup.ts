import type { Connection } from 'mongoose';
import { aiModels } from '../ai/repository.js';
import {
  DURATION_BUCKETS_SEC,
  integrationsModels,
  type AnalyticsAiChatDayDoc,
  type AnalyticsDayDoc,
  type DurationAggDoc,
} from '../../infra/mongo/models/integrations.js';
import { ticketingModels, type TicketDoc } from '../../infra/mongo/models/ticketing.js';
import { op } from '../../infra/mongo/trusted.js';
import { localDayRange } from './time.js';

/*
 * Daily rollups (ARCHITECTURE 11). Every metric is attributed to the local day its event
 * happened on (created, first response, resolution, SLA met/breached, triage, draft decision,
 * CSAT), so only recent days change and the scheduler recomputes today and yesterday. Backlog is
 * "unresolved at the end of the day" from createdAt/resolvedAt/closedAt (reopen history is not
 * kept, so a reopened ticket counts as unresolved from its creation).
 */

/** Nearest-rank percentile of sorted values (null for none). */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1] ?? null;
}

export function durationAgg(seconds: readonly number[]): DurationAggDoc {
  const sorted = [...seconds].sort((a, b) => a - b);
  const hist = DURATION_BUCKETS_SEC.map(() => 0);
  for (const s of sorted) {
    const i = DURATION_BUCKETS_SEC.findIndex((b) => s <= b);
    hist[i >= 0 ? i : hist.length - 1] = (hist[i >= 0 ? i : hist.length - 1] ?? 0) + 1;
  }
  return {
    count: sorted.length,
    sumSec: sorted.reduce((a, b) => a + b, 0),
    medianSec: percentile(sorted, 0.5),
    p90Sec: percentile(sorted, 0.9),
    hist,
  };
}

const secondsBetween = (a: Date, b: Date) =>
  Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));

const inc = (m: Record<string, number>, k: string) => {
  m[k] = (m[k] ?? 0) + 1;
};

type TicketRow = Pick<
  TicketDoc,
  | '_id'
  | 'channel'
  | 'priority'
  | 'createdAt'
  | 'firstResponseAt'
  | 'resolvedAt'
  | 'closedAt'
  | 'sla'
  | 'counts'
  | 'csat'
  | 'slaStartedAt'
  | 'aiChat'
>;

/** When the team's clock started: the AI handover for AI-first chats, else creation. */
const teamStart = (t: TicketRow) => t.slaStartedAt ?? t.createdAt;

/** Computes one local day of a workspace (tenant scope). Returns null when it has no data. */
export async function computeDay(
  connection: Connection,
  workspaceId: string,
  day: string,
  timezone: string,
  now: Date,
): Promise<Omit<AnalyticsDayDoc, '_id'> | null> {
  const { start, end } = localDayRange(day, timezone);
  const tickets = ticketingModels(connection).tickets;
  const ai = aiModels(connection);
  // Tickets in the trash (deleted, often spam) no longer count; days already rolled up keep
  // their aggregate numbers (only today and yesterday are recomputed).
  const live = { workspaceId, deletedAt: null };
  const ws = { workspaceId };
  const range = op({ $gte: start, $lt: end });
  const fields = {
    channel: 1,
    priority: 1,
    createdAt: 1,
    firstResponseAt: 1,
    resolvedAt: 1,
    closedAt: 1,
    sla: 1,
    counts: 1,
    csat: 1,
    slaStartedAt: 1,
    'aiChat.resolution': 1,
  };
  const find = (filter: Record<string, unknown>) =>
    tickets
      .find({ ...live, ...filter })
      .select(fields)
      .lean<TicketRow[]>()
      .exec();

  const [created, firstAnswered, resolvedAll, frBreached, resBreached, rated] = await Promise.all([
    find({ createdAt: range }),
    find({ firstResponseAt: range }),
    find({ resolvedAt: range }),
    find({ 'sla.firstResponseBreachedAt': range }),
    find({ 'sla.resolutionBreachedAt': range }),
    find({ 'csat.at': range }),
  ]);

  // Created, per channel/priority and per elapsed local hour (23 or 25 on DST days).
  const hours = Math.round((end.getTime() - start.getTime()) / 3_600_000);
  const byHour = Array.from({ length: hours }, () => 0);
  const byChannel: Record<string, number> = {};
  const byPriority: Record<string, number> = {};
  for (const t of created) {
    inc(byChannel, t.channel);
    inc(byPriority, t.priority);
    const h = Math.floor((t.createdAt.getTime() - start.getTime()) / 3_600_000);
    const i = Math.min(hours - 1, Math.max(0, h));
    byHour[i] = (byHour[i] ?? 0) + 1;
  }

  // Resolved by the team: chats the AI resolved (ADR-0019) are reported under aiChat instead.
  const resolved = resolvedAll.filter((t) => !t.aiChat?.resolution);
  // First response and resolution: durations from when the team's clock started (the handover
  // for AI-first chats) and SLA met (late ones count on their breach day).
  const firstResponse = durationAgg(
    firstAnswered.flatMap((t) =>
      t.firstResponseAt ? [secondsBetween(teamStart(t), t.firstResponseAt)] : [],
    ),
  );
  const resolution = durationAgg(
    resolved.flatMap((t) => (t.resolvedAt ? [secondsBetween(teamStart(t), t.resolvedAt)] : [])),
  );
  const frMet = firstAnswered.filter(
    (t) =>
      t.sla.firstResponseDueAt &&
      t.firstResponseAt &&
      t.firstResponseAt <= t.sla.firstResponseDueAt,
  ).length;
  const resMet = resolved.filter(
    (t) => t.sla.resolutionDueAt && t.resolvedAt && t.resolvedAt <= t.sla.resolutionDueAt,
  ).length;

  // Backlog: created before the end of the day and not resolved or closed by then.
  const backlogRows = await tickets
    .aggregate<{ _id: string; n: number }>([
      {
        $match: {
          ...live,
          createdAt: { $lt: end },
          $and: [
            { $or: [{ resolvedAt: null }, { resolvedAt: { $gte: end } }] },
            { $or: [{ closedAt: null }, { closedAt: { $gte: end } }] },
          ],
        },
      },
      { $group: { _id: '$priority', n: { $sum: 1 } } },
    ])
    .exec();
  const backlogByPriority = Object.fromEntries(backlogRows.map((r) => [r._id, r.n]));
  const backlogTotal = backlogRows.reduce((a, r) => a + r.n, 0);

  // AI-handled: resolved tickets whose every outbound message was an approved, unedited draft.
  let aiHandled = 0;
  if (resolved.length > 0) {
    const sentAsIs = await ai.drafts
      .aggregate<{ _id: unknown; n: number }>([
        {
          $match: {
            ...ws,
            ticketId: { $in: resolved.map((t) => t._id) },
            outcome: 'accepted',
            sentMessageId: { $ne: null },
          },
        },
        { $group: { _id: '$ticketId', n: { $sum: 1 } } },
      ])
      .exec();
    const byTicket = new Map(sentAsIs.map((r) => [String(r._id), r.n]));
    aiHandled = resolved.filter((t) => {
      const n = byTicket.get(String(t._id)) ?? 0;
      return n > 0 && n === t.counts.outbound;
    }).length;
  }

  const [triaged, overridden, decided] = await Promise.all([
    ai.triage.countDocuments({ ...ws, createdAt: range }).exec(),
    ai.triage
      .countDocuments({ ...ws, overrides: op({ $elemMatch: { at: { $gte: start, $lt: end } } }) })
      .exec(),
    ai.drafts
      .find({ ...ws, decidedAt: range, outcome: op({ $in: ['accepted', 'edited', 'rejected'] }) })
      .select({ outcome: 1, editRatio: 1 })
      .lean<{ outcome: string; editRatio: number | null }[]>()
      .exec(),
  ]);
  const drafts = { accepted: 0, edited: 0, rejected: 0, editRatioSum: 0 };
  for (const d of decided) {
    if (d.outcome === 'accepted') drafts.accepted++;
    else if (d.outcome === 'edited') {
      drafts.edited++;
      drafts.editRatioSum += d.editRatio ?? 0;
    } else drafts.rejected++;
  }

  const csat = { responses: 0, sum: 0, distribution: [0, 0, 0, 0, 0] };
  for (const t of rated) {
    const score = t.csat?.score ?? 0;
    if (score < 1 || score > 5) continue;
    csat.responses++;
    csat.sum += score;
    csat.distribution[score - 1] = (csat.distribution[score - 1] ?? 0) + 1;
  }

  const aiChat = await computeAiChat(connection, workspaceId, start, end);
  const aiChatEvents =
    aiChat.started +
    aiChat.answeredTurns +
    aiChat.resolved.confirmed +
    aiChat.resolved.assumed +
    aiChat.reopenedAfterAi +
    aiChat.handedOver.total;
  const empty =
    aiChatEvents +
      created.length +
      firstAnswered.length +
      resolvedAll.length +
      frBreached.length +
      resBreached.length +
      csat.responses +
      triaged +
      overridden +
      decided.length +
      backlogTotal ===
    0;
  if (empty) return null;
  return {
    workspaceId,
    day,
    timezone,
    created: { total: created.length, byChannel, byPriority, byHour },
    resolution,
    firstResponse,
    backlogEnd: { total: backlogTotal, byPriority: backlogByPriority },
    sla: {
      firstResponse: { met: frMet, breached: frBreached.length },
      resolution: { met: resMet, breached: resBreached.length },
    },
    ai: { resolved: resolved.length, aiHandled, triaged, overridden, drafts },
    csat,
    aiChat,
    computedAt: now,
  };
}

/**
 * AI-first widget chat counters for a local day (ADR-0019 section 7): conversations started,
 * answers sent, resolutions (confirmed / assumed, by resolution time), reopens after an AI
 * resolution, handovers by reason and gate (by handover time), visitor feedback and answer
 * latency (from the turn log).
 */
export async function computeAiChat(
  connection: Connection,
  workspaceId: string,
  start: Date,
  end: Date,
): Promise<AnalyticsAiChatDayDoc> {
  const tickets = ticketingModels(connection).tickets;
  const turns = aiModels(connection).chatTurns;
  // Chats in the trash are left out, like every other count of the day (computeDay).
  const live = { workspaceId, deletedAt: null };
  const range = () => op({ $gte: start, $lt: end });
  const [started, resolvedRows, reopened, handedRows, allTurns] = await Promise.all([
    tickets.countDocuments({ ...live, 'aiChat.startedAt': range() }).exec(),
    tickets
      .find({ ...live, 'aiChat.resolution.at': range() })
      .select({ 'aiChat.resolution': 1 })
      .lean<Pick<TicketDoc, 'aiChat'>[]>()
      .exec(),
    tickets.countDocuments({ ...live, 'aiChat.lastReopenedAt': range() }).exec(),
    tickets
      .find({ ...live, 'aiChat.handover.at': range() })
      .select({ 'aiChat.handover': 1 })
      .lean<Pick<TicketDoc, 'aiChat'>[]>()
      .exec(),
    turns
      .find({ workspaceId, createdAt: range() })
      .select({ ticketId: 1, decision: 1, feedback: 1, latencyMs: 1 })
      .lean<
        {
          ticketId: TicketDoc['_id'];
          decision: string;
          feedback: string | null;
          latencyMs: number | null;
        }[]
      >()
      .exec(),
  ]);
  // The turn log has no deletion mark: turns of trashed chats are dropped by their ticket.
  const turnTickets = [...new Map(allTurns.map((t) => [String(t.ticketId), t.ticketId])).values()];
  const trashed = new Set(
    turnTickets.length === 0
      ? []
      : (
          await tickets
            .find({ workspaceId, _id: op({ $in: turnTickets }), deletedAt: op({ $type: 'date' }) })
            .select({ _id: 1 })
            .lean<Pick<TicketDoc, '_id'>[]>()
            .exec()
        ).map((t) => String(t._id)),
  );
  const turnRows = allTurns.filter((t) => !trashed.has(String(t.ticketId)));
  const byReason: Record<string, number> = {};
  const byGate: Record<string, number> = {};
  for (const t of handedRows) {
    const h = t.aiChat?.handover;
    if (!h) continue;
    inc(byReason, h.reason);
    inc(byGate, h.gate);
  }
  const answered = turnRows.filter((t) => t.decision === 'answered');
  return {
    started,
    answeredTurns: answered.length,
    resolved: {
      confirmed: resolvedRows.filter((t) => t.aiChat?.resolution?.by === 'visitor_confirmed')
        .length,
      assumed: resolvedRows.filter((t) => t.aiChat?.resolution?.by === 'assumed_idle').length,
    },
    reopenedAfterAi: reopened,
    handedOver: { total: handedRows.filter((t) => t.aiChat?.handover).length, byReason },
    handoverByGate: byGate,
    feedback: {
      helpful: turnRows.filter((t) => t.feedback === 'helpful').length,
      notHelpful: turnRows.filter((t) => t.feedback === 'not_helpful').length,
    },
    answerLatency: durationAgg(
      answered.flatMap((t) => (t.latencyMs !== null ? [Math.round(t.latencyMs / 1000)] : [])),
    ),
  };
}

/** Recomputes and stores one day (or removes it when it has no data). Tenant scope. */
export async function rollupDay(
  connection: Connection,
  workspaceId: string,
  day: string,
  timezone: string,
  now: Date,
): Promise<void> {
  const days = integrationsModels(connection).analyticsDays;
  const doc = await computeDay(connection, workspaceId, day, timezone, now);
  if (!doc) {
    await days.deleteOne({ workspaceId, day }).exec();
    return;
  }
  await days.replaceOne({ workspaceId, day }, doc, { upsert: true }).exec();
}
