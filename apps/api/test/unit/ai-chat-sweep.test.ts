import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';
import type { TicketAiChatDoc, TicketDoc } from '../../src/infra/mongo/models/ticketing.js';
import {
  AI_CHAT_STALE_ANSWERED_MS,
  AI_CHAT_STALE_UNANSWERED_MS,
  classifyStale,
  staleChatJob,
} from '../../src/modules/ai/sweep.js';

/** The AI-chat backstop sweep (review L1): which AI-active chats are stale, and the job queued. */

const T0 = Date.parse('2026-12-02T10:00:00Z');
const inbound = new mongoose.Types.ObjectId();
const answer = new mongoose.Types.ObjectId();

function row(
  o: Partial<TicketAiChatDoc> = {},
  lastMessageAt = T0,
  t: { status?: TicketDoc['status']; mergedIntoId?: mongoose.Types.ObjectId | null } = {},
) {
  const aiChat: TicketAiChatDoc = {
    state: 'ai_active',
    turns: 0,
    startedAt: new Date(T0),
    lastTurnAt: null,
    lastInboundId: inbound,
    lastAnswerId: null,
    handover: null,
    summary: null,
    resolution: null,
    reopenCount: 0,
    lastReopenedAt: null,
    followUpEmail: null,
    followUpEmailChanges: 0,
    visitorVerified: false,
    ...o,
  };
  return {
    _id: new mongoose.Types.ObjectId(),
    workspaceId: 'w'.repeat(26),
    status: t.status ?? ('open' as const),
    mergedIntoId: t.mergedIntoId ?? null,
    lastMessageAt: new Date(lastMessageAt),
    aiChat,
  };
}

describe('AI chat sweep', () => {
  it('an unanswered visitor message is stale after 2 minutes (watchdog)', () => {
    expect(classifyStale(row(), T0 + AI_CHAT_STALE_UNANSWERED_MS - 1)).toBeNull();
    const s = classifyStale(row(), T0 + AI_CHAT_STALE_UNANSWERED_MS);
    expect(s).toMatchObject({ kind: 'unanswered', messageId: String(inbound) });
    if (!s) return;
    expect(staleChatJob(s, 7)).toMatchObject({
      type: 'ai.chat.watchdog',
      workspaceId: s.workspaceId,
      payload: { ticketId: s.ticketId, messageId: String(inbound) },
      idempotencyKey: `ai.chat.sweep:${String(inbound)}:7`,
    });
  });

  it('an answer left idle is stale only after 35 minutes (assumed-resolution check)', () => {
    const answered = row({ turns: 1, lastAnswerId: answer, lastTurnAt: new Date(T0 + 5_000) });
    expect(classifyStale(answered, T0 + 30 * 60_000)).toBeNull();
    const s = classifyStale(answered, T0 + AI_CHAT_STALE_ANSWERED_MS);
    expect(s).toMatchObject({ kind: 'idle', messageId: String(answer) });
    if (!s) return;
    expect(staleChatJob(s, 9)).toMatchObject({
      type: 'ai.chat.idle',
      payload: { ticketId: s.ticketId, answerMessageId: String(answer) },
    });
  });

  it('a visitor message after the answer is the unanswered case', () => {
    const later = row({ turns: 1, lastAnswerId: answer, lastTurnAt: new Date(T0) }, T0 + 60_000);
    expect(classifyStale(later, T0 + 60_000 + AI_CHAT_STALE_UNANSWERED_MS)).toMatchObject({
      kind: 'unanswered',
      messageId: String(inbound),
    });
  });

  it('an answer to the latest visitor message is never "unanswered" (re-review L-2)', () => {
    // Answer stored, turn record not yet: the answer replied to the latest visitor message.
    const answered = row(
      { turns: 1, lastAnswerId: answer, answeredInboundId: inbound, lastTurnAt: new Date(T0) },
      T0 + 1_000,
    );
    expect(classifyStale(answered, T0 + 1_000 + AI_CHAT_STALE_UNANSWERED_MS)).toBeNull();
    expect(classifyStale(answered, T0 + 1_000 + AI_CHAT_STALE_ANSWERED_MS)).toMatchObject({
      kind: 'idle',
    });
  });

  it('merged or closed chats are never swept (re-review M1)', () => {
    const late = T0 + 60 * 60_000;
    expect(
      classifyStale(row({}, T0, { mergedIntoId: new mongoose.Types.ObjectId() }), late),
    ).toBeNull();
    expect(classifyStale(row({}, T0, { status: 'closed' }), late)).toBeNull();
  });

  it('chats the AI no longer holds as active are never swept', () => {
    for (const state of ['handed_over', 'ai_resolved'] as const) {
      expect(classifyStale(row({ state }), T0 + 60 * 60_000)).toBeNull();
    }
  });
});
