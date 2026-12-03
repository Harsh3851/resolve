import type { AiHandoverReason, WidgetAiHours } from '@resolve/shared';

/*
 * Fixed widget lines of AI-first chat (ADR-0019), written by code and never by a model: the AI
 * disclosure above the first answer, the handover line (in or out of team hours, with an ETA
 * worded around the configured SLA target, never a promise), the resolved line and the takeover
 * line. Pure functions (unit-tested); English only in P1.
 */

export const RESOLVED_TEXT =
  "Glad that helped. We've marked this chat as resolved. Send a message any time if you need more help.";
export const TAKEOVER_TEXT = 'A member of our support team has joined.';

/** Reasons the visitor hears as "our assistant can't answer this right now" (never "budget"). */
const UNAVAILABLE: ReadonlySet<AiHandoverReason> = new Set([
  'ai_budget',
  'high_traffic',
  'ai_unavailable',
  'ai_off',
]);

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** The AI disclosure shown above the first AI answer (EU AI Act Art. 50, at first interaction). */
export function introText(assistantName: string, workspaceName: string): string {
  return `You're chatting with ${assistantName}, an AI assistant. It answers from ${workspaceName}'s help articles and can make mistakes. Ask for a person any time.`;
}

/** Local weekday (0 = Sunday) and minutes since midnight of `now` in `timezone`. */
export function localClock(now: Date, timezone: string): { day: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = DAY_NAMES.indexOf(get('weekday') as (typeof DAY_NAMES)[number]);
  return {
    day: day < 0 ? 0 : day,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
};

/** Whether the team is within its hours at `now` (`always`: yes; no windows: never). */
export function withinHours(hours: WidgetAiHours, now: Date): boolean {
  if (hours.mode === 'always') return true;
  let clock: { day: number; minutes: number };
  try {
    clock = localClock(now, hours.timezone);
  } catch {
    return true;
  }
  return hours.windows.some(
    (w) =>
      w.day === clock.day &&
      clock.minutes >= toMinutes(w.start) &&
      clock.minutes < toMinutes(w.end),
  );
}

/** "Mon–Fri 10:00–19:00, Sat 10:00–14:00 (Asia/Kolkata)": consecutive days with one window merged. */
export function describeHours(hours: WidgetAiHours): string {
  const byWindow = new Map<string, number[]>();
  for (const w of [...hours.windows].sort(
    (a, b) => a.day - b.day || a.start.localeCompare(b.start),
  )) {
    const key = `${w.start}–${w.end}`;
    byWindow.set(key, [...(byWindow.get(key) ?? []), w.day]);
  }
  const parts: string[] = [];
  for (const [window, days] of byWindow) {
    const unique = [...new Set(days)].sort((a, b) => a - b);
    const runs: string[] = [];
    let start = unique[0];
    for (let i = 0; i < unique.length; i++) {
      const cur = unique[i];
      const next = unique[i + 1];
      if (cur === undefined || start === undefined) continue;
      if (next !== cur + 1) {
        const from = DAY_NAMES[start] ?? '';
        const to = DAY_NAMES[cur] ?? '';
        runs.push(start === cur ? to : `${from}–${to}`);
        start = next;
      }
    }
    parts.push(`${runs.join(', ')} ${window}`);
  }
  return parts.length > 0 ? `${parts.join(', ')} (${hours.timezone})` : `(${hours.timezone})`;
}

/** "15 minutes", "1 hour", "4 hours" (minutes below two hours, whole hours above). */
export function formatDuration(mins: number): string {
  if (mins < 120) return `${String(mins)} ${mins === 1 ? 'minute' : 'minutes'}`;
  const h = Math.ceil(mins / 60);
  return `${String(h)} ${h === 1 ? 'hour' : 'hours'}`;
}

export interface HandoverCopySettings {
  handoverMessage: string | null;
  offlineMessage: string | null;
  hours: WidgetAiHours;
}

/**
 * The handover line: offline copy outside team hours, otherwise the (tenant-replaceable) first
 * sentence plus an ETA line when an SLA policy exists for `normal` priority.
 */
export function handoverText(
  settings: HandoverCopySettings,
  input: { reason: AiHandoverReason; now: Date; firstResponseMins: number | null },
): string {
  if (!withinHours(settings.hours, input.now)) {
    return (
      settings.offlineMessage ??
      `Our team is offline right now. We're available ${describeHours(settings.hours)}. Your message is saved and a teammate will reply in this chat when we're back.`
    );
  }
  const first =
    settings.handoverMessage ??
    (UNAVAILABLE.has(input.reason)
      ? "Our assistant can't answer this right now, so we're connecting you with our support team. They can see this conversation, so you won't need to repeat yourself."
      : "I'm connecting you with our support team. They can see this conversation, so you won't need to repeat yourself.");
  const eta =
    input.firstResponseMins !== null && input.firstResponseMins > 0
      ? ` Our team usually replies within ${formatDuration(input.firstResponseMins)}.`
      : '';
  return `${first}${eta}`;
}
