import type { JobSpec } from '../../infra/jobs/queue.js';
import type { TicketDoc } from '../../infra/mongo/models/ticketing.js';
import { AI_CHAT_IDLE_JOB, AI_CHAT_WATCHDOG_JOB } from './jobs.js';

/*
 * Backstop for AI-first chats (ADR-0019): a chat the AI holds is hidden from the default inbox,
 * so it must never stay `ai_active` because a job died (answer job lost, watchdog or idle job
 * dead-lettered, a superseded edge case). A recurring system job finds AI-active chats with no
 * activity and queues, per chat and in its own workspace scope:
 * - the watchdog (hand over with `ai_unavailable`) when the latest visitor message has had no
 *   answer for AI_CHAT_STALE_UNANSWERED_MS;
 * - the assumed-resolution check when an answer has been the last message for longer than the
 *   idle window plus a grace period (the idle job should have run).
 */

export const AI_CHAT_SWEEP_JOB = 'ai.chat.sweep';
/** How often the sweep runs. */
export const AI_CHAT_SWEEP_INTERVAL_MS = 2 * 60_000;
/** A visitor message the AI has not answered or handed over after this long is stale. */
export const AI_CHAT_STALE_UNANSWERED_MS = 2 * 60_000;
/** The idle job runs at 30 minutes; the sweep steps in 5 minutes later. */
export const AI_CHAT_STALE_ANSWERED_MS = 35 * 60_000;
/** Chats handled per sweep (the next sweep takes the rest). */
export const AI_CHAT_SWEEP_BATCH = 200;

export interface StaleChat {
  workspaceId: string;
  ticketId: string;
  kind: 'unanswered' | 'idle';
  /** The visitor message (unanswered) or the AI answer (idle) the follow-up job checks. */
  messageId: string;
}

export type StaleChatRow = Pick<
  TicketDoc,
  '_id' | 'workspaceId' | 'status' | 'mergedIntoId' | 'lastMessageAt' | 'aiChat'
>;

/** Classifies one AI-active chat at `now`, or null while it is not stale. */
export function classifyStale(t: StaleChatRow, now: number): StaleChat | null {
  const c = t.aiChat;
  // Merged or closed chats are nobody's to answer: every follow-up job would be a no-op.
  if (c?.state !== 'ai_active' || t.mergedIntoId || t.status === 'closed') return null;
  const quietFor = now - t.lastMessageAt.getTime();
  // The answer is the latest message when it replied to the latest visitor message (older
  // documents without `answeredInboundId`: when no visitor message came after it).
  const answeredLast =
    c.lastAnswerId !== null &&
    (c.answeredInboundId
      ? String(c.answeredInboundId) === String(c.lastInboundId ?? '')
      : c.lastTurnAt !== null && c.lastTurnAt.getTime() >= t.lastMessageAt.getTime());
  if (answeredLast && c.lastAnswerId) {
    return quietFor >= AI_CHAT_STALE_ANSWERED_MS
      ? {
          workspaceId: t.workspaceId,
          ticketId: String(t._id),
          kind: 'idle',
          messageId: String(c.lastAnswerId),
        }
      : null;
  }
  if (quietFor >= AI_CHAT_STALE_UNANSWERED_MS && c.lastInboundId) {
    return {
      workspaceId: t.workspaceId,
      ticketId: String(t._id),
      kind: 'unanswered',
      messageId: String(c.lastInboundId),
    };
  }
  return null;
}

/** The follow-up job for one stale chat, in the chat's workspace (one per chat per sweep slot). */
export function staleChatJob(s: StaleChat, slot: number): JobSpec {
  return s.kind === 'unanswered'
    ? {
        type: AI_CHAT_WATCHDOG_JOB,
        workspaceId: s.workspaceId,
        payload: { ticketId: s.ticketId, messageId: s.messageId },
        idempotencyKey: `ai.chat.sweep:${s.messageId}:${String(slot)}`,
        maxAttempts: 3,
      }
    : {
        type: AI_CHAT_IDLE_JOB,
        workspaceId: s.workspaceId,
        payload: { ticketId: s.ticketId, answerMessageId: s.messageId },
        idempotencyKey: `ai.chat.sweep-idle:${s.messageId}:${String(slot)}`,
        maxAttempts: 3,
      };
}
