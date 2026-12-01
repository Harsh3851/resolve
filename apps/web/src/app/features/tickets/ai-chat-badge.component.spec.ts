import { aiChatBadge } from './ai-chat-badge.component';
import { handoverText } from './data/ai-handover-notifier';

describe('AI chat badges and handover snackbar', () => {
  const base = { turns: 1, handoverAt: null, handoverReason: null, resolvedBy: null } as const;

  it('labels each AI chat state, with the reason as detail', () => {
    expect(aiChatBadge(null)).toBeNull();
    expect(aiChatBadge({ ...base, state: 'ai_active' })?.label).toBe('AI handling');
    const handover = aiChatBadge({
      ...base,
      state: 'handed_over',
      handoverReason: 'sensitive_topic',
    });
    expect(handover?.label).toBe('AI handover');
    expect(handover?.tone).toBe('warning');
    expect(handover?.detail).toBe('Sensitive topic');
    const resolved = aiChatBadge({
      ...base,
      state: 'ai_resolved',
      resolvedBy: 'visitor_confirmed',
    });
    expect(resolved?.label).toBe('Resolved by AI');
    expect(resolved?.tone).toBe('success');
    expect(resolved?.detail).toBe('Confirmed by the customer');
  });

  it('words the handover snackbar with the number and reason label', () => {
    expect(handoverText({ number: 42, reason: 'customer_requested' })).toEqual({
      title: 'Chat #42 handed over by AI',
      description: 'Customer asked for a person',
    });
  });
});
