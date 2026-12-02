import type {
  WidgetConversation,
  WidgetConversationMode,
  WidgetMessage,
  WidgetPublicConfig,
} from '@resolve/shared';
import { fill, type Strings } from './i18n.js';

/*
 * Pure rules for the AI-first chat (ADR-0019), kept apart from the DOM so they are unit tested:
 * which subtitle the header shows, when the feedback row and the follow-up email form appear,
 * how system lines change the mode, and what the live region says.
 */

/**
 * An API without AI answers (older deployment, version skew with a cached widget.js) sends no
 * `ai` block and no conversation mode: the widget then behaves as the classic human chat.
 */
export function withAiDefaults(config: WidgetPublicConfig): WidgetPublicConfig {
  const ai = (config as Partial<WidgetPublicConfig>).ai;
  return {
    ...config,
    ai: {
      enabled: ai?.enabled === true,
      assistantName: typeof ai?.assistantName === 'string' ? ai.assistantName : '',
    },
  };
}

export function conversationWithDefaults(c: WidgetConversation): WidgetConversation {
  const raw = c as Partial<WidgetConversation>;
  return {
    ...c,
    mode: raw.mode === 'ai' ? 'ai' : 'human',
    handoverReason: raw.handoverReason ?? null,
    followUpEmail: raw.followUpEmail ?? null,
    followUpEmailChangesLeft: raw.followUpEmailChangesLeft ?? 0,
  };
}

/**
 * Whether the conversation is with the team for good: the server reports `human` after an AI
 * handover or a teammate taking over (a handover reason is set). From then on the widget never
 * goes back to AI mode, whatever a late response says.
 */
export function humanForGood(c: WidgetConversation): boolean {
  return c.mode === 'human' && c.handoverReason !== null;
}

/**
 * Sticky human mode: once a conversation is with the team (`humanFor` is its id), a response
 * that still says `ai` (a POST answered before the handover, a stale resync) keeps `human` and
 * the handover reason already known. Other conversations and `human` updates pass unchanged.
 */
export function keepHuman(
  next: WidgetConversation,
  current: WidgetConversation | null,
  humanFor: string | null,
): WidgetConversation {
  if (next.mode === 'human' || humanFor !== next.id) return next;
  const reason = next.handoverReason ?? (current?.id === next.id ? current.handoverReason : null);
  return { ...next, mode: 'human', handoverReason: reason };
}

/** Wait this long after a visitor message in AI mode before offering a person (spec 2.2). */
export const SLOW_ANSWER_MS = 20_000;

/**
 * The slow-answer offer is due only while the AI still has the open conversation and the newest
 * message (an intro line aside) is still the visitor's: anything else means it was answered.
 */
export function slowOfferDue(
  conversation: WidgetConversation | null,
  messages: readonly Pick<WidgetMessage, 'author' | 'kind'>[],
): boolean {
  if (!canAskForPerson(conversation)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && !(m.author === 'system' && m.kind === 'intro')) return m.author === 'visitor';
  }
  return false;
}

/** Same shape check as the API (`emailSchema`): one @, a dot in the domain, no spaces. */
export function isValidEmail(raw: string): boolean {
  const v = raw.trim();
  return v.length <= 254 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(v);
}

/** The assistant name, never empty (the API default is `AI assistant`). */
export function assistantName(config: WidgetPublicConfig, t: Strings): string {
  return config.ai.assistantName.trim() || t.aiAssistant;
}

/**
 * Header subtitle: pre-chat with AI answers on, AI active (the "ask for a person" promise only
 * while the button is offered; a chat the AI resolved keeps the AI label alone), handed over;
 * classic chats (AI off, no AI involvement) keep the plain header.
 */
export function subtitleFor(
  config: WidgetPublicConfig,
  conversation: WidgetConversation | null,
  t: Strings,
): string {
  const name = assistantName(config, t);
  if (!conversation) return config.ai.enabled ? fill(t.preChatAiSubtitle, { name }) : '';
  if (conversation.mode === 'ai')
    return fill(canAskForPerson(conversation) ? t.aiSubtitle : t.aiResolvedSubtitle, { name });
  return conversation.handoverReason !== null ? t.humanSubtitle : '';
}

/** "Talk to a person" is offered while the AI has an open conversation. */
export function canAskForPerson(conversation: WidgetConversation | null): boolean {
  return (
    conversation !== null &&
    conversation.mode === 'ai' &&
    conversation.status !== 'resolved' &&
    conversation.status !== 'closed'
  );
}

/** Mode after a system line: a handover or a teammate joining makes it `human` for good. */
export function modeAfter(
  mode: WidgetConversationMode,
  message: Pick<WidgetMessage, 'author' | 'kind'>,
): WidgetConversationMode {
  if (message.author === 'agent') return 'human';
  if (message.author === 'system' && (message.kind === 'handover' || message.kind === 'takeover'))
    return 'human';
  return mode;
}

export type FollowUpState =
  | { readonly show: false }
  | { readonly show: true; readonly saved: string | null; readonly canChange: boolean };

/**
 * The optional follow-up email: after an AI handover (human mode, with a reason), while the
 * server allows changes. The server decides who may leave one (it reports no changes left for
 * signed-in visitors), so the widget does not second-guess it.
 */
export function followUpState(conversation: WidgetConversation | null): FollowUpState {
  if (
    conversation?.mode !== 'human' ||
    conversation.handoverReason === null ||
    conversation.status === 'closed'
  )
    return { show: false };
  const saved = conversation.followUpEmail;
  const canChange = conversation.followUpEmailChangesLeft > 0;
  if (saved === null && !canChange) return { show: false };
  return { show: true, saved, canChange };
}

/**
 * The AI answer that should carry the feedback row: the newest message, if it is an AI answer
 * the server asks feedback on, while the AI still has the conversation. Anything newer (a
 * visitor message, a system line) retires the row.
 */
export function feedbackTarget(
  messages: readonly WidgetMessage[],
  mode: WidgetConversationMode,
): string | null {
  if (mode !== 'ai') return null;
  const last = messages.at(-1);
  return last?.author === 'ai' && last.askFeedback === true ? last.id : null;
}

/** Short live-region text for a message that arrives while the panel is closed. */
export function announcementFor(
  message: Pick<WidgetMessage, 'author' | 'kind'>,
  t: Strings,
): string | null {
  switch (message.author) {
    case 'agent':
      return t.newMessage;
    case 'ai':
      return t.announceAi;
    case 'system':
      if (message.kind === 'handover' || message.kind === 'takeover') return t.announceHandover;
      if (message.kind === 'resolved') return t.announceResolved;
      return null;
    default:
      return null;
  }
}

/** Whether a message ends the "waiting for the AI" period (the slow-answer timer). */
export function endsAiWait(message: Pick<WidgetMessage, 'author' | 'kind'>): boolean {
  return (
    message.author === 'ai' ||
    message.author === 'agent' ||
    (message.author === 'system' && message.kind !== 'intro')
  );
}
