import { type AnalyticsDay, TICKET_CHANNELS, type TicketChannel } from '@resolve/shared';
import { formatDuration } from '../../tickets/data/sla';
import { type DayRange } from './analytics-api';

const DAY_MS = 86_400_000;
/** The API accepts at most 366 days between `from` and `to`. */
export const MAX_RANGE_DAYS = 367;

/** Today as YYYY-MM-DD in an IANA time zone (the workspace's reporting zone). */
export function localToday(timeZone: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** YYYY-MM-DD plus n days (calendar arithmetic, no time zone involved). */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Inclusive number of days in a range. */
export function rangeLength(range: DayRange): number {
  return Math.round((Date.parse(range.to) - Date.parse(range.from)) / DAY_MS) + 1;
}

/** The last `days` days up to and including today in the reporting zone. */
export function presetRange(days: number, timeZone: string, now = new Date()): DayRange {
  const to = localToday(timeZone, now);
  return { from: addDays(to, -(days - 1)), to };
}

/** Why a custom range cannot be used, or null when it is fine. */
export function rangeProblem(range: DayRange, today: string): string | null {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(range.from) || !day.test(range.to)) return 'Choose both dates.';
  if (range.from > range.to) return 'The start date must be on or before the end date.';
  if (range.from > today) return 'The range must include today or earlier days.';
  if (rangeLength(range) > MAX_RANGE_DAYS - 1) return 'Choose at most 366 days.';
  return null;
}

/** YYYY-MM-DD as DD-MM-YYYY (the app's date format). */
export function displayDay(day: string): string {
  const [y, m, d] = day.split('-');
  return y && m && d ? `${d}-${m}-${y}` : day;
}

/** A duration in seconds ("2h 5m"), or a dash when there were no samples. */
export function formatSeconds(sec: number | null): string {
  return sec === null ? '–' : formatDuration(sec * 1000);
}

/** A 0-1 rate as a whole percentage, or a dash. */
export function formatRate(rate: number | null): string {
  return rate === null ? '–' : `${Math.round(rate * 100)}%`;
}

export interface VolumeBucket {
  /** First day of the bucket (YYYY-MM-DD). */
  readonly start: string;
  /** Human label: "01-12" for a day, "w/c 01-12" for a week. */
  readonly label: string;
  readonly total: number;
  readonly byChannel: Readonly<Record<TicketChannel, number>>;
}

const zeroChannels = (): Record<TicketChannel, number> => ({ email: 0, widget: 0, api: 0 });

/**
 * Tickets created per bucket across the whole range (days without a rollup count as zero):
 * one bucket per day up to 92 days, per week beyond that so bars stay readable.
 */
export function volumeBuckets(days: readonly AnalyticsDay[], range: DayRange): VolumeBucket[] {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const weekly = rangeLength(range) > 92;
  const buckets: VolumeBucket[] = [];
  let current: { start: string; total: number; byChannel: Record<TicketChannel, number> } | null =
    null;
  let index = 0;
  for (let day = range.from; day <= range.to; day = addDays(day, 1), index++) {
    if (!current || !weekly || index % 7 === 0) {
      if (current) buckets.push(finish(current, weekly));
      current = { start: day, total: 0, byChannel: zeroChannels() };
    }
    const d = byDay.get(day);
    if (!d) continue;
    current.total += d.created.total;
    for (const ch of TICKET_CHANNELS) current.byChannel[ch] += d.created.byChannel[ch] ?? 0;
  }
  if (current) buckets.push(finish(current, weekly));
  return buckets;
}

function finish(
  b: { start: string; total: number; byChannel: Record<TicketChannel, number> },
  weekly: boolean,
): VolumeBucket {
  const short = displayDay(b.start).slice(0, 5);
  return { ...b, label: weekly ? `w/c ${short}` : short };
}

/** The newest `computedAt` of the rollups (when the numbers were last refreshed). */
export function lastComputed(days: readonly AnalyticsDay[]): string | null {
  let latest: string | null = null;
  for (const d of days) if (!latest || d.computedAt > latest) latest = d.computedAt;
  return latest;
}

/**
 * An even axis maximum (2, 4 or 10 x 10^n) at or above the largest value, so the half-way
 * gridline is a whole number too.
 */
export function niceMax(value: number): number {
  if (value <= 2) return 2;
  const exp = 10 ** Math.floor(Math.log10(value));
  for (const step of [2, 4, 10]) if (step * exp >= value) return step * exp;
  return 20 * exp;
}
