import type { AnalyticsDayDoc } from '../../../infra/mongo/models/integrations.js';
import { durationAgg } from '../../analytics/rollup.js';

/*
 * Analytics history of the demo workspace: daily rollups for the 30 days before the seeded
 * tickets (which all arrived in the last 3 days; the real job rolls up the last 4). The numbers
 * are generated from a fixed-seed PRNG per day offset, so every demo shows the same, plausible
 * history: weekday peaks, a quieter weekend, a slowly growing AI-handled share, a mostly happy
 * CSAT distribution, and an occasional SLA breach.
 */

/** Days of synthetic history. */
export const HISTORY_DAYS = 30;
/** Days 4..33 before the demo; the last 4 days (seeded tickets) come from the real rollup. */
export const FIRST_OFFSET = 4;

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

function split(total: number, weights: readonly number[], rand: () => number): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const out = weights.map((w) => Math.floor((total * w) / sum));
  let rest = total - out.reduce((a, b) => a + b, 0);
  while (rest-- > 0) {
    const i = Math.floor(rand() * out.length);
    out[i] = (out[i] ?? 0) + 1;
  }
  return out;
}

/** One synthetic day. `offset` days before `now` (UTC). */
export function historyDay(
  offset: number,
  now: Date,
): Omit<AnalyticsDayDoc, '_id' | 'workspaceId' | 'computedAt'> {
  const rand = prng(1_000 + offset);
  const date = new Date(now.getTime() - offset * 86_400_000);
  const weekday = date.getUTCDay();
  const weekend = weekday === 0 || weekday === 6;
  const total = Math.round((weekend ? 6 : 14) + rand() * (weekend ? 4 : 9));
  const [email = 0, widget = 0] = split(total, [3, 1], rand);
  const [low = 0, normal = 0, high = 0, urgent = 0] = split(total, [4, 9, 4, 1], rand);
  const byHour = split(
    total,
    [0, 0, 0, 0, 0, 0, 1, 2, 4, 6, 7, 6, 5, 6, 6, 5, 4, 3, 2, 2, 1, 1, 0, 0],
    rand,
  );
  // Agents answer most mail within an hour or two; a few wait overnight.
  const firstResponse = Array.from({ length: Math.max(0, total - 1) }, () =>
    Math.round(rand() < 0.85 ? 300 + rand() * 5_400 : 14_400 + rand() * 43_200),
  );
  const resolved = Math.max(0, total - Math.round(rand() * 3));
  const resolution = Array.from({ length: resolved }, () =>
    Math.round(rand() < 0.7 ? 1_800 + rand() * 21_600 : 43_200 + rand() * 172_800),
  );
  const frBreached = firstResponse.filter((s) => s > 14_400).length;
  const resBreached = resolution.filter((s) => s > 86_400).length;
  // The AI-handled share grows as the knowledge base matures (older days lower).
  const aiShare = 0.18 + (0.22 * (HISTORY_DAYS - offset)) / HISTORY_DAYS;
  const aiHandled = Math.round(resolved * aiShare * (0.8 + rand() * 0.4));
  const accepted = Math.round(total * 0.35 * (0.7 + rand() * 0.6));
  const edited = Math.round(total * 0.2 * (0.7 + rand() * 0.6));
  const rejected = Math.round(total * 0.06 * rand() * 2);
  const responses = Math.round(resolved * 0.3 * (0.6 + rand() * 0.8));
  const distribution = split(responses, [1, 1, 2, 6, 12], rand);
  const backlog = Math.round(4 + rand() * 6);
  const [bLow = 0, bNormal = 0, bHigh = 0, bUrgent = 0] = split(backlog, [3, 5, 2, 0.3], rand);
  return {
    day: utcDay(date),
    timezone: 'UTC',
    created: {
      total,
      byChannel: { email, widget },
      byPriority: { low, normal, high, urgent },
      byHour,
    },
    resolution: durationAgg(resolution),
    firstResponse: durationAgg(firstResponse),
    backlogEnd: {
      total: backlog,
      byPriority: { low: bLow, normal: bNormal, high: bHigh, urgent: bUrgent },
    },
    sla: {
      firstResponse: { met: firstResponse.length - frBreached, breached: frBreached },
      resolution: { met: resolution.length - resBreached, breached: resBreached },
    },
    ai: {
      resolved,
      aiHandled,
      triaged: total,
      overridden: Math.round(total * 0.08 * rand() * 2),
      drafts: {
        accepted,
        edited,
        rejected,
        editRatioSum: Math.round(edited * (0.12 + rand() * 0.15) * 1_000) / 1_000,
      },
    },
    csat: {
      responses: distribution.reduce((a, b) => a + b, 0),
      sum: distribution.reduce((a, n, i) => a + n * (i + 1), 0),
      distribution,
    },
  };
}

/** The history days, oldest first. */
export function historyDays(now: Date) {
  return Array.from({ length: HISTORY_DAYS }, (_, i) =>
    historyDay(FIRST_OFFSET + HISTORY_DAYS - 1 - i, now),
  );
}
