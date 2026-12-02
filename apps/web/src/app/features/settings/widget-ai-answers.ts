import {
  AI_ANSWERS_DEFAULT_TIMEZONE,
  AI_ANSWERS_MAX_TOPICS,
  type AiAnswersBlocker,
  type SensitiveTopic,
  type WidgetAiAnswers,
  type WidgetAiHours,
} from '@resolve/shared';

/*
 * Rules behind Settings > Chat widget > AI answers (ADR-0019), apart from the component so they
 * are unit tested: blocker copy and links, topic ids and keywords, team-hours checks.
 */

/**
 * The server values behind the AI answers form. The form resets only when these change, so a
 * save elsewhere on the page (appearance, origins, the on/off switch) keeps unsaved AI edits.
 */
export function aiFormKey(ai: WidgetAiAnswers): string {
  return JSON.stringify([
    ai.audience,
    ai.maxTurns,
    ai.assistantName,
    ai.sourcesMode,
    ai.handoverMessage,
    ai.offlineMessage,
    ai.sensitiveTopics,
    ai.hours,
  ]);
}

export interface BlockerCopy {
  readonly text: string;
  /** Where to fix it (a dashboard route), when the workspace can fix it at all. */
  readonly link: {
    readonly route: string;
    readonly label: string;
    readonly fragment?: string;
  } | null;
}

export const BLOCKER_COPY: Readonly<Record<AiAnswersBlocker, BlockerCopy>> = {
  operator: {
    text: 'AI answers are not available on this deployment. The server operator has not allowed tenant AI.',
    link: null,
  },
  no_provider: {
    text: 'No AI provider is configured on this server, so the assistant cannot answer.',
    link: null,
  },
  ai_disabled: {
    text: 'AI is off for this workspace.',
    link: { route: '/settings/ai', label: 'Turn on AI in Settings > AI' },
  },
  consent_outdated: {
    text: 'The AI terms changed since they were accepted.',
    link: { route: '/settings/ai', label: 'Accept the updated AI terms in Settings > AI' },
  },
  pii_redaction_off: {
    text: 'Personal data masking must stay on for AI answers.',
    link: { route: '/settings/ai', label: 'Turn on PII masking in Settings > AI' },
  },
  widget_disabled: {
    text: 'The chat widget is off.',
    link: { route: '/settings/widget', label: 'Enable the widget first', fragment: 'w-status' },
  },
};

/** Default copy, shown as placeholders for the custom messages (the server uses it when empty). */
export const DEFAULT_HANDOVER_MESSAGE =
  "I'm connecting you with our support team. They can see this conversation, so you won't need to repeat yourself.";
export const DEFAULT_OFFLINE_MESSAGE =
  "Our team is offline right now. Your message is saved and a teammate will reply in this chat when we're back.";

export const DAY_LABELS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/** A topic id from its label: lower-case letters, digits and underscores, unique, 2-32 chars. */
export function topicIdFor(label: string, taken: readonly string[]): string {
  let base = label
    .toLowerCase()
    .normalize('NFKD')
    // Drop the accents NFKD split off ("é" -> "e"), then everything else becomes "_".
    .replace(/\p{M}+/gu, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  if (base.length < 2) base = 'topic';
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}_${n}`;
  return id;
}

/** A keyword as the API stores it (trimmed, lower case), or null when it is not 2-60 characters. */
export function normaliseKeyword(raw: string): string | null {
  const k = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  return k.length >= 2 && k.length <= 60 ? k : null;
}

export function canAddTopic(topics: readonly SensitiveTopic[]): boolean {
  return topics.length < AI_ANSWERS_MAX_TOPICS;
}

/** First problem with the team hours, or null. */
export function hoursProblem(hours: WidgetAiHours): string | null {
  if (hours.mode === 'always') return null;
  if (!hours.timezone.trim()) return 'Choose a time zone for the schedule.';
  try {
    new Intl.DateTimeFormat('en-IN', { timeZone: hours.timezone });
  } catch {
    return `"${hours.timezone}" is not a time zone. Use a name such as ${AI_ANSWERS_DEFAULT_TIMEZONE}.`;
  }
  if (hours.windows.length === 0)
    return 'Add at least one day with hours, or choose Always available.';
  for (const w of hours.windows) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(w.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.end))
      return 'Times must be HH:mm (24 h).';
    if (w.end <= w.start)
      return `${DAY_LABELS[w.day] ?? 'A day'}: the end must be after the start.`;
  }
  return null;
}

/** The text and link for each blocker, in the order the API lists them. */
export function blockerCopies(blockedBy: readonly AiAnswersBlocker[]): readonly BlockerCopy[] {
  return blockedBy.map((b) => BLOCKER_COPY[b]);
}
