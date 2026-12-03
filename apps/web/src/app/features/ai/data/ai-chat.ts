import {
  AI_HANDOVER_REASON_LABELS,
  DEFAULT_SENSITIVE_TOPICS,
  type AiChatDetail,
  type AiChatGate,
  type AiChatTurn,
} from '@resolve/shared';
import { formatDateTime } from '../../../core/format/date';

/*
 * View rules for the AI summary card of an AI-first widget chat (ADR-0019). Everything the
 * model derived from customer text (`intent`) is shown as inert plain text.
 */

export const GATE_LABELS: Readonly<Record<AiChatGate, string>> = {
  rules: 'Rule check (before any AI call)',
  budget: 'AI budget or rate limit',
  retrieval: 'Help article search',
  model: 'AI model decision',
  checks: 'Source checks on the answer',
  error: 'AI error or timeout',
  visitor: 'Customer request',
  agent: 'Teammate',
};

export type SentimentBucket = 'negative' | 'neutral' | 'positive';

/** -1..1 from the last model turn, bucketed like triage sentiment. */
export function sentimentBucket(score: number | null): SentimentBucket | null {
  if (score === null) return null;
  if (score <= -0.25) return 'negative';
  if (score >= 0.25) return 'positive';
  return 'neutral';
}

/** Header line of the card. */
export function chatHeadline(chat: AiChatDetail): string {
  switch (chat.state) {
    case 'ai_active':
      return 'The AI assistant is answering this chat';
    case 'handed_over': {
      const reason = chat.handover?.reason ?? chat.handoverReason;
      const at = chat.handover?.at ?? chat.handoverAt;
      return [
        'AI handover',
        reason ? AI_HANDOVER_REASON_LABELS[reason] : null,
        at ? formatDateTime(at) : null,
      ]
        .filter((part): part is string => !!part)
        .join(' · ');
    }
    case 'ai_resolved':
      return chat.resolvedBy === 'assumed_idle'
        ? 'Resolved by AI (no reply after the answer)'
        : 'Resolved by AI (confirmed by customer)';
  }
}

/** A workspace topic id as its label (default topics), else the id made readable. */
export function topicLabel(id: string | null): string | null {
  if (!id) return null;
  return DEFAULT_SENSITIVE_TOPICS.find((t) => t.id === id)?.label ?? id.replace(/_/g, ' ');
}

/**
 * Defangs anything that looks like a link or domain in model-derived text, so nothing in it can
 * be clicked or mistaken for a trusted address (prompt-injection hygiene).
 */
export function defangText(text: string): string {
  return text.replace(/\b(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b\S*/gi, (token) =>
    token.replace(/^http/i, 'hxxp').replace(/\./g, '[.]'),
  );
}

export function turnDecisionLabel(turn: Pick<AiChatTurn, 'decision'>): string {
  switch (turn.decision) {
    case 'answered':
      return 'Answered';
    case 'handover':
      return 'Handed over';
    case 'superseded':
      return 'Skipped (a newer message arrived)';
  }
}

export function feedbackLabel(turn: Pick<AiChatTurn, 'feedback'>): string | null {
  switch (turn.feedback) {
    case 'helpful':
      return 'Customer: helpful';
    case 'not_helpful':
      return 'Customer: not helpful';
    default:
      return null;
  }
}

/** "Customer asked for a person ('agent se baat')": the reason and the matched phrase. */
export function handoverWhy(chat: AiChatDetail): string | null {
  const h = chat.handover;
  if (!h) return null;
  const label = AI_HANDOVER_REASON_LABELS[h.reason];
  return h.matched ? `${label} ('${defangText(h.matched.slice(0, 60))}')` : label;
}

export interface TurnRow {
  readonly turn: AiChatTurn;
  /**
   * "AI reply 2" (the turn number: AI answers already sent + 1 when the AI decided), or
   * "AI reply 2 (message 1 of 2)" when several visitor messages share it: superseded ones, then
   * the one the AI decided on.
   */
  readonly label: string;
  /** Articles once each (retrieval can return several passages of one article). */
  readonly articles: AiChatTurn['articles'];
}

/** Display rows for the turn log: stable labels and de-duplicated articles. */
export function turnRows(turnLog: readonly AiChatTurn[]): TurnRow[] {
  const totals = new Map<number, number>();
  for (const t of turnLog) totals.set(t.turn, (totals.get(t.turn) ?? 0) + 1);
  const seen = new Map<number, number>();
  return turnLog.map((turn) => {
    const total = totals.get(turn.turn) ?? 1;
    const index = (seen.get(turn.turn) ?? 0) + 1;
    seen.set(turn.turn, index);
    const ids = new Set<string>();
    const articles = turn.articles.filter((a) => !ids.has(a.documentId) && ids.add(a.documentId));
    return {
      turn,
      label:
        total > 1
          ? `AI reply ${String(turn.turn)} (message ${String(index)} of ${String(total)})`
          : `AI reply ${String(turn.turn)}`,
      articles,
    };
  });
}
