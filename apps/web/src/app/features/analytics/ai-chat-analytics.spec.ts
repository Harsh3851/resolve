import { type AiChatSummary, aiChatStats, formatRate, lastDays } from './ai-chat-analytics';

const summary = (over: Partial<AiChatSummary> = {}): AiChatSummary => ({
  started: 20,
  answeredTurns: 31,
  resolved: { confirmed: 9, assumed: 2 },
  reopenedAfterAi: 1,
  handedOver: {
    total: 8,
    byReason: { customer_requested: 3, sensitive_topic: 3, no_kb_match: 1, max_turns: 1 },
  },
  handoverByGate: { rules: 6, retrieval: 1, visitor: 1 },
  feedback: { helpful: 9, notHelpful: 3 },
  answerLatency: { count: 31, meanSec: 2.9, medianSec: 2.4, p90Sec: 5.1 },
  resolutionRateConfirmed: 8 / 19,
  resolutionRateAssumed: 2 / 19,
  handoverRate: 8 / 19,
  helpfulness: 0.75,
  ...over,
});

describe('AI chat analytics', () => {
  it('derives the card figures from the summary (no deflection figure)', () => {
    const s = aiChatStats(summary());
    expect(s.ended).toBe(19);
    expect(s.handovers).toBe(8);
    expect(s.feedbackCount).toBe(12);
    expect(s.medianAnswerSec).toBe(2.4);
    expect(Object.keys(s)).not.toContain('deflection');
    // Ordered by count; ties keep the fixed reason order.
    expect(s.topReasons.map((r) => [r.reason, r.count])).toEqual([
      ['customer_requested', 3],
      ['sensitive_topic', 3],
      ['no_kb_match', 1],
    ]);
    expect(s.topReasons[0]?.label).toBe('Customer asked for a person');
    expect(s.topReasons[0]?.share).toBeCloseTo(3 / 8);
  });

  it('formats rates and says so when there is no data', () => {
    expect(formatRate(0.756)).toBe('76%');
    expect(formatRate(null)).toBe('No data yet');
    const empty = aiChatStats(
      summary({
        started: 0,
        resolved: { confirmed: 0, assumed: 0 },
        handedOver: { total: 0, byReason: {} },
        resolutionRateConfirmed: null,
      }),
    );
    expect(empty.ended).toBe(0);
    expect(empty.topReasons).toEqual([]);
  });

  it('builds an inclusive local-day range', () => {
    expect(lastDays(30, new Date(2026, 11, 1, 15, 0))).toEqual({
      from: '2026-11-02',
      to: '2026-12-01',
    });
  });
});
