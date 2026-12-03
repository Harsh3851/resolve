import type { WidgetConversation, WidgetMessage, WidgetPublicConfig } from '@resolve/shared';
import { describe, expect, it } from 'vitest';
import {
  announcementFor,
  assistantName,
  canAskForPerson,
  conversationWithDefaults,
  endsAiWait,
  feedbackTarget,
  followUpState,
  humanForGood,
  isValidEmail,
  keepHuman,
  modeAfter,
  slowOfferDue,
  subtitleFor,
  withAiDefaults,
} from '../src/ai.js';
import { fill, strings } from '../src/i18n.js';

const t = strings('en');

const config = (ai: { enabled: boolean; assistantName: string }): WidgetPublicConfig => ({
  title: 'Acme help',
  greeting: '',
  accentColor: '#0f766e',
  position: 'right',
  locale: 'en',
  kbSuggestions: true,
  identityMode: 'off',
  ai,
});

const conv = (over: Partial<WidgetConversation> = {}): WidgetConversation => ({
  id: '0'.repeat(24),
  status: 'open',
  createdAt: '2026-12-01T10:00:00.000Z',
  mode: 'ai',
  handoverReason: null,
  followUpEmail: null,
  followUpEmailChangesLeft: 3,
  ...over,
});

let seq = 0;
const msg = (over: Partial<WidgetMessage>): WidgetMessage => ({
  id: (++seq).toString(16).padStart(24, '0'),
  author: 'visitor',
  text: 'hi',
  attachments: [],
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});

describe('AI chat rules (ADR-0019)', () => {
  it('fills placeholders and keeps unknown ones', () => {
    expect(fill('{name} is typing...', { name: 'Asha' })).toBe('Asha is typing...');
    expect(fill('{name} and {other}', { name: 'Asha' })).toBe('Asha and {other}');
  });

  it('uses the assistant name, falling back to "AI assistant" when blank', () => {
    expect(assistantName(config({ enabled: true, assistantName: 'Asha' }), t)).toBe('Asha');
    expect(assistantName(config({ enabled: true, assistantName: '  ' }), t)).toBe('AI assistant');
  });

  it('picks the header subtitle by mode; classic chats keep a plain header', () => {
    const on = config({ enabled: true, assistantName: 'Asha' });
    const off = config({ enabled: false, assistantName: 'Asha' });
    expect(subtitleFor(on, null, t)).toBe('Asha · answers from our help centre');
    expect(subtitleFor(off, null, t)).toBe('');
    expect(subtitleFor(on, conv(), t)).toBe('Asha (AI) · You can ask for a person any time');
    expect(subtitleFor(on, conv({ mode: 'human', handoverReason: 'customer_requested' }), t)).toBe(
      'Support team',
    );
    expect(subtitleFor(on, conv({ mode: 'human' }), t)).toBe('');
    // A chat the AI resolved stays `ai` but offers no person: no "ask any time" promise.
    expect(subtitleFor(on, conv({ status: 'resolved' }), t)).toBe('Asha (AI)');
    expect(canAskForPerson(conv({ status: 'resolved' }))).toBe(false);
  });

  it('offers "Talk to a person" only while the AI has an open conversation', () => {
    expect(canAskForPerson(null)).toBe(false);
    expect(canAskForPerson(conv())).toBe(true);
    expect(canAskForPerson(conv({ status: 'pending' }))).toBe(true);
    expect(canAskForPerson(conv({ mode: 'human' }))).toBe(false);
    expect(canAskForPerson(conv({ status: 'resolved' }))).toBe(false);
    expect(canAskForPerson(conv({ status: 'closed' }))).toBe(false);
  });

  it('switches to human for good on a handover, a takeover or an agent reply', () => {
    expect(modeAfter('ai', { author: 'system', kind: 'handover' })).toBe('human');
    expect(modeAfter('ai', { author: 'system', kind: 'takeover' })).toBe('human');
    expect(modeAfter('ai', { author: 'agent' })).toBe('human');
    expect(modeAfter('ai', { author: 'system', kind: 'intro' })).toBe('ai');
    expect(modeAfter('ai', { author: 'system', kind: 'resolved' })).toBe('ai');
    expect(modeAfter('ai', { author: 'ai' })).toBe('ai');
    // Sticky: nothing brings the AI back.
    expect(modeAfter('human', { author: 'ai' })).toBe('human');
  });

  it('shows the feedback row only on the newest AI answer that asks for it, in AI mode', () => {
    const answer = msg({ author: 'ai', askFeedback: true });
    expect(feedbackTarget([msg({}), answer], 'ai')).toBe(answer.id);
    expect(feedbackTarget([msg({}), answer], 'human')).toBeNull();
    expect(feedbackTarget([answer, msg({})], 'ai')).toBeNull();
    expect(feedbackTarget([answer, msg({ author: 'system', kind: 'handover' })], 'ai')).toBeNull();
    expect(feedbackTarget([msg({ author: 'ai', askFeedback: false })], 'ai')).toBeNull();
    expect(feedbackTarget([msg({ author: 'ai' })], 'ai')).toBeNull();
    expect(feedbackTarget([], 'ai')).toBeNull();
  });

  it('offers the follow-up email after an AI handover while the server allows it', () => {
    const handed = conv({ mode: 'human', handoverReason: 'sensitive_topic' });
    expect(followUpState(handed)).toEqual({ show: true, saved: null, canChange: true });
    expect(followUpState(conv())).toEqual({ show: false });
    expect(followUpState(conv({ mode: 'human' }))).toEqual({ show: false });
    expect(followUpState({ ...handed, status: 'closed' })).toEqual({ show: false });
    expect(followUpState(null)).toEqual({ show: false });
    expect(
      followUpState({ ...handed, followUpEmail: 'a@b.in', followUpEmailChangesLeft: 0 }),
    ).toEqual({ show: true, saved: 'a@b.in', canChange: false });
    // Signed-in visitors: the server reports no changes left and no email, so no form.
    expect(followUpState({ ...handed, followUpEmailChangesLeft: 0 })).toEqual({ show: false });
  });

  it('keeps a chat that is with the team in human mode, whatever a late response says', () => {
    const handed = conv({ mode: 'human', handoverReason: 'customer_requested' });
    expect(humanForGood(handed)).toBe(true);
    expect(humanForGood(conv({ mode: 'human' }))).toBe(false);
    expect(humanForGood(conv())).toBe(false);
    const stale = conv({ followUpEmailChangesLeft: 2 });
    // Sticky: mode and the known reason survive, other fields come from the response.
    expect(keepHuman(stale, handed, handed.id)).toEqual({
      ...stale,
      mode: 'human',
      handoverReason: 'customer_requested',
    });
    // Not sticky for this conversation (or none yet): the response wins.
    expect(keepHuman(stale, handed, null)).toBe(stale);
    expect(keepHuman(conv({ id: '1'.repeat(24) }), handed, handed.id).mode).toBe('ai');
    // A human update always passes through.
    const takeover = conv({ mode: 'human', handoverReason: 'agent_takeover' });
    expect(keepHuman(takeover, handed, handed.id)).toBe(takeover);
  });

  it('offers a person after a slow answer only while the visitor still waits on the AI', () => {
    const visitor = msg({});
    const intro = msg({ author: 'system', kind: 'intro' });
    expect(slowOfferDue(conv(), [visitor])).toBe(true);
    expect(slowOfferDue(conv(), [visitor, intro])).toBe(true);
    expect(slowOfferDue(conv(), [visitor, msg({ author: 'ai' })])).toBe(false);
    expect(slowOfferDue(conv(), [visitor, msg({ author: 'system', kind: 'handover' })])).toBe(
      false,
    );
    expect(
      slowOfferDue(conv({ mode: 'human', handoverReason: 'customer_requested' }), [visitor]),
    ).toBe(false);
    expect(slowOfferDue(conv({ status: 'resolved' }), [visitor])).toBe(false);
    expect(slowOfferDue(conv(), [])).toBe(false);
    expect(slowOfferDue(null, [visitor])).toBe(false);
  });

  it('validates emails like the API shape check', () => {
    for (const ok of ['priya@customer.example', ' a.b+c@d.co.in '])
      expect(isValidEmail(ok)).toBe(true);
    for (const bad of ['', 'priya', 'priya@', '@x.in', 'a b@c.in', 'a@b', 'a@b.', 'a@@b.in'])
      expect(isValidEmail(bad)).toBe(false);
    expect(isValidEmail(`${'a'.repeat(250)}@b.in`)).toBe(false);
  });

  it('announces short status text, never the full message twice', () => {
    expect(announcementFor({ author: 'ai' }, t)).toBe('AI assistant replied');
    expect(announcementFor({ author: 'system', kind: 'handover' }, t)).toBe(
      'Connected to the support team',
    );
    expect(announcementFor({ author: 'system', kind: 'takeover' }, t)).toBe(
      'Connected to the support team',
    );
    expect(announcementFor({ author: 'system', kind: 'resolved' }, t)).toBe('Chat resolved');
    expect(announcementFor({ author: 'system', kind: 'intro' }, t)).toBeNull();
    expect(announcementFor({ author: 'agent' }, t)).toBe('New message from support');
    expect(announcementFor({ author: 'visitor' }, t)).toBeNull();
  });

  it('ends the slow-answer wait on an answer, a reply or a status line (not the intro)', () => {
    expect(endsAiWait({ author: 'ai' })).toBe(true);
    expect(endsAiWait({ author: 'agent' })).toBe(true);
    expect(endsAiWait({ author: 'system', kind: 'handover' })).toBe(true);
    expect(endsAiWait({ author: 'system', kind: 'intro' })).toBe(false);
    expect(endsAiWait({ author: 'visitor' })).toBe(false);
  });

  it('keeps every new UI string free of placeholder copy', () => {
    for (const [key, value] of Object.entries(t)) {
      expect(value, key).not.toMatch(/TODO|lorem|xxx/i);
      expect(value.trim(), key).not.toBe('');
    }
  });

  it('treats an API without AI answers (version skew) as the classic chat', () => {
    const { ai: _ai, ...old } = config({ enabled: true, assistantName: 'Asha' });
    expect(withAiDefaults(old as WidgetPublicConfig).ai).toEqual({
      enabled: false,
      assistantName: '',
    });
    expect(withAiDefaults(config({ enabled: true, assistantName: 'Asha' })).ai.enabled).toBe(true);
    const legacy = { id: '0'.repeat(24), status: 'open', createdAt: '2026-12-01T10:00:00.000Z' };
    expect(conversationWithDefaults(legacy as WidgetConversation)).toEqual({
      ...legacy,
      mode: 'human',
      handoverReason: null,
      followUpEmail: null,
      followUpEmailChangesLeft: 0,
    });
    expect(conversationWithDefaults(conv()).mode).toBe('ai');
  });
});
