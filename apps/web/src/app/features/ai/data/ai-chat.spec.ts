import { type AiChatDetail } from '@resolve/shared';
import {
  chatHeadline,
  defangText,
  feedbackLabel,
  handoverWhy,
  sentimentBucket,
  topicLabel,
  turnDecisionLabel,
  turnRows,
} from './ai-chat';
import { chatCardStale } from '../ai-panel.component';

export function makeChat(overrides: Partial<AiChatDetail> = {}): AiChatDetail {
  return {
    state: 'handed_over',
    turns: 1,
    handoverReason: 'customer_requested',
    handoverAt: '2026-12-01T10:05:00.000Z',
    resolvedBy: null,
    handover: {
      reason: 'customer_requested',
      at: '2026-12-01T10:05:00.000Z',
      gate: 'rules',
      matched: 'agent se baat',
    },
    resolvedAt: null,
    startedAt: '2026-12-01T10:00:00.000Z',
    summary: {
      intent: 'Refund for order 4411 not received',
      sentiment: -0.6,
      topic: 'billing_dispute',
      visitorVerified: false,
      followUpEmail: 'priya@customer.example',
    },
    turnLog: [
      {
        turn: 1,
        at: '2026-12-01T10:01:00.000Z',
        decision: 'answered',
        reason: null,
        gate: 'checks',
        articles: [
          {
            documentId: 'doc1',
            title: 'Refund policy',
            anchor: null,
            similarity: 0.81,
            verified: true,
          },
        ],
        answerMessageId: 'a'.repeat(24),
        feedback: 'not_helpful',
        checks: { sentences: 2, heldBack: [], judge: 'supported' },
        latencyMs: 2300,
      },
    ],
    ...overrides,
  };
}

describe('AI chat card rules', () => {
  it('buckets sentiment like triage', () => {
    expect(sentimentBucket(null)).toBeNull();
    expect(sentimentBucket(-0.6)).toBe('negative');
    expect(sentimentBucket(-0.25)).toBe('negative');
    expect(sentimentBucket(0)).toBe('neutral');
    expect(sentimentBucket(0.25)).toBe('positive');
  });

  it('writes the headline per state with the reason label and the date', () => {
    expect(chatHeadline(makeChat())).toMatch(
      /^AI handover · Customer asked for a person · \d{2}-\d{2}-2026 \d{2}:\d{2}$/,
    );
    expect(chatHeadline(makeChat({ state: 'ai_active', handover: null }))).toBe(
      'The AI assistant is answering this chat',
    );
    expect(chatHeadline(makeChat({ state: 'ai_resolved', resolvedBy: 'visitor_confirmed' }))).toBe(
      'Resolved by AI (confirmed by customer)',
    );
    expect(chatHeadline(makeChat({ state: 'ai_resolved', resolvedBy: 'assumed_idle' }))).toBe(
      'Resolved by AI (no reply after the answer)',
    );
  });

  it('explains the handover with the matched phrase, defanged and capped', () => {
    expect(handoverWhy(makeChat())).toBe("Customer asked for a person ('agent se baat')");
    expect(handoverWhy(makeChat({ handover: null }))).toBeNull();
    const long = makeChat({
      handover: {
        reason: 'sensitive_topic',
        at: '2026-12-01T10:05:00.000Z',
        gate: 'rules',
        matched: 'see https://evil.example/x ' + 'x'.repeat(80),
      },
    });
    const why = handoverWhy(long) ?? '';
    expect(why).toContain('hxxps://evil[.]example/x');
    expect(why).not.toContain('https://');
  });

  it('defangs links and domains in model-derived text but leaves numbers alone', () => {
    expect(defangText('Visit http://pay.example.com now')).toBe(
      'Visit hxxp://pay[.]example[.]com now',
    );
    expect(defangText('mail bank.co.in today')).toBe('mail bank[.]co[.]in today');
    expect(defangText('Order 4.5 kg, version 2.1')).toBe('Order 4.5 kg, version 2.1');
  });

  it('labels topics, decisions and feedback', () => {
    expect(topicLabel('billing_dispute')).toBe('Billing dispute');
    expect(topicLabel('warranty_claims')).toBe('warranty claims');
    expect(topicLabel(null)).toBeNull();
    expect(turnDecisionLabel({ decision: 'answered' })).toBe('Answered');
    expect(turnDecisionLabel({ decision: 'handover' })).toBe('Handed over');
    expect(feedbackLabel({ feedback: 'helpful' })).toBe('Customer: helpful');
    expect(feedbackLabel({ feedback: null })).toBeNull();
  });

  it('labels turns that share a stored number and lists each article once', () => {
    const [first] = makeChat().turnLog;
    if (!first) throw new Error('fixture has a turn');
    const article = first.articles[0];
    if (!article) throw new Error('fixture has an article');
    const superseded = {
      ...first,
      turn: 2,
      decision: 'superseded' as const,
      articles: [article, { ...article, similarity: 0.7 }],
    };
    const handover = { ...first, turn: 2, decision: 'handover' as const, articles: [] };
    const rows = turnRows([first, superseded, handover]);
    expect(rows.map((r) => r.label)).toEqual([
      'AI reply 1',
      'AI reply 2 (message 1 of 2)',
      'AI reply 2 (message 2 of 2)',
    ]);
    expect(rows[1]?.articles.map((a) => a.title)).toEqual(['Refund policy']);
  });

  it('reloads the summary card when an edit took the chat over (state moved on)', () => {
    expect(chatCardStale('handed_over', 'ai_active')).toBeTrue();
    expect(chatCardStale('handed_over', 'ai_resolved')).toBeTrue();
    expect(chatCardStale('ai_active', 'ai_active')).toBeFalse();
    expect(chatCardStale(null, 'ai_active')).toBeFalse();
    expect(chatCardStale('handed_over', null)).toBeFalse();
  });
});
