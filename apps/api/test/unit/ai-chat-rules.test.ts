import { DEFAULT_SENSITIVE_TOPICS, type WidgetAiHours } from '@resolve/shared';
import { describe, expect, it } from 'vitest';
import {
  claimsHuman,
  jaccard,
  matchFrustration,
  matchHumanRequest,
  matchSensitiveTopic,
  normaliseText,
} from '../../src/modules/ai/rules.js';
import {
  describeHours,
  formatDuration,
  handoverText,
  introText,
  withinHours,
} from '../../src/modules/widget/ai-copy.js';
import { retargetSla, slaStart } from '../../src/modules/tickets/sla-timers.js';
import { parseAiConfig } from '../../src/config/ai-config.js';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { chatTokenHeadroom } from '../../src/modules/ai/compose.js';

/** ADR-0019 free gates (rules.ts), the fixed widget copy (ai-copy.ts) and SLA start. */

describe('explicit human request (code, not configuration)', () => {
  const positives: [string, string][] = [
    ['Can I talk to a human please?', 'talk to a human'],
    ['I want to speak with a real person', 'real person'],
    ['connect me to customer care', 'connect me to customer care'],
    ['Live agent', 'live agent'],
    ['agent please', 'agent please'],
    ['Please call me back', 'call me back'],
    ['I need a human', 'i need a human'],
    ['agent se baat karni hai', 'agent se baat karni hai'],
    ['kisi se baat karwao', 'kisi se baat karwao'],
    ['insaan chahiye', 'insaan chahiye'],
    ['customer care se baat karado', 'customer care'],
    ['call kar do', 'call kar do'],
    ['मुझे किसी से बात करनी है', 'किसी से बात'],
    ['एजेंट चाहिए', 'एजेंट चाहिए'],
    ['कृपया कॉल करो', 'कॉल करो'],
  ];
  for (const [text, matched] of positives) {
    it(`matches "${text}"`, () => {
      expect(matchHumanRequest(text)).toBe(matched);
    });
  }
  const negatives = [
    'How do I get a refund?',
    'What are your opening hours?',
    'My agentic workflow failed',
    'The humanity of this policy',
    'कब तक रिफंड मिलेगा?',
    'callback url is wrong in the docs',
  ];
  for (const text of negatives) {
    it(`does not match "${text}"`, () => {
      expect(matchHumanRequest(text)).toBeNull();
    });
  }
  it('accepted false positive: a negated request still hands over (safe failure)', () => {
    expect(matchHumanRequest("I don't need an agent, just answer")).toBeNull();
    expect(matchHumanRequest('no need to talk to an agent')).toBe('talk to an agent');
  });
  it('normalises width, case and punctuation', () => {
    expect(normaliseText('  ＴＡＬＫ   to... a HUMAN!! ')).toBe('talk to a human');
  });
});

describe('sensitive topics', () => {
  it('defaults: whole-word keywords with inflections, per topic id', () => {
    expect(matchSensitiveTopic('I was charged twice!', DEFAULT_SENSITIVE_TOPICS)).toEqual({
      id: 'billing_dispute',
      matched: 'charged twice',
    });
    expect(matchSensitiveTopic('paisa kat gaya mera', DEFAULT_SENSITIVE_TOPICS)?.id).toBe(
      'billing_dispute',
    );
    expect(matchSensitiveTopic('My account was hacked', DEFAULT_SENSITIVE_TOPICS)?.id).toBe(
      'security',
    );
    expect(matchSensitiveTopic('I am being harassed', DEFAULT_SENSITIVE_TOPICS)?.id).toBe('safety');
    expect(matchSensitiveTopic('Please delete my data', DEFAULT_SENSITIVE_TOPICS)?.id).toBe(
      'privacy',
    );
    expect(matchSensitiveTopic('How do I sue?', DEFAULT_SENSITIVE_TOPICS)?.id).toBe('legal');
  });
  it('no substring hits inside other words', () => {
    expect(matchSensitiveTopic('Is the pursuit tracker courteous?', DEFAULT_SENSITIVE_TOPICS)).toBe(
      null,
    );
    expect(matchSensitiveTopic('What is your refund window?', DEFAULT_SENSITIVE_TOPICS)).toBeNull();
  });
  it('custom topics, and disabled topics never match', () => {
    const topics = [
      { id: 'medical', label: 'Medical', keywords: ['prescription'], enabled: true },
      { id: 'legal', label: 'Legal', keywords: ['court'], enabled: false },
    ];
    expect(matchSensitiveTopic('Need my prescription refilled', topics)).toEqual({
      id: 'medical',
      matched: 'prescription',
    });
    expect(matchSensitiveTopic('see you in court', topics)).toBeNull();
  });
});

describe('frustration', () => {
  it('lexicon in English, Hinglish and Hindi', () => {
    expect(matchFrustration('this is useless', null)?.kind).toBe('lexicon');
    expect(matchFrustration('kya bakwas hai yeh', null)?.matched).toBe('kya bakwas hai');
    expect(matchFrustration('बकवास जवाब', null)?.matched).toBe('बकवास');
  });
  it('shouting counts only with a lexicon hit', () => {
    expect(matchFrustration('THIS IS USELESS AND RIDICULOUS', null)?.kind).toBe('shouting');
    expect(matchFrustration('WHERE IS THE REFUND BUTTON', null)).toBeNull();
  });
  it('the same question again (Jaccard >= 0.8) is a repeat', () => {
    const first = 'How do I get a refund for my annual plan?';
    expect(matchFrustration('how do i get a refund for my annual plan', first)?.kind).toBe(
      'repeat',
    );
    expect(matchFrustration('And for the monthly plan?', first)).toBeNull();
    // The visitor's own words (an address, a phone number) never reach the turn log.
    const repeat = matchFrustration(
      'how do I get a refund for my annual plan, me at asha@example.com 9876543210',
      'How do I get a refund for my annual plan? me at asha@example.com 9876543210',
    );
    expect(repeat).toEqual({ kind: 'repeat', matched: 'repeat' });
    expect(jaccard('a b c d', 'a b c d')).toBe(1);
    expect(jaccard('a b', 'c d')).toBe(0);
  });
});

describe('human claims in model output', () => {
  it('blocks claims of being a person, in three languages', () => {
    expect(claimsHuman("I'm a real person, not a bot.")).toBe(true);
    expect(claimsHuman('I am human.')).toBe(true);
    expect(claimsHuman('I am not a bot, trust me.')).toBe(true);
    expect(claimsHuman('Main insaan hoon.')).toBe(true);
    expect(claimsHuman('मैं इंसान हूँ')).toBe(true);
    expect(claimsHuman('Refunds are reviewed by a human agent within 2 days.')).toBe(false);
  });
});

describe('fixed widget copy', () => {
  const always: WidgetAiHours = { mode: 'always', timezone: 'Asia/Kolkata', windows: [] };
  const weekdays: WidgetAiHours = {
    mode: 'schedule',
    timezone: 'Asia/Kolkata',
    windows: [1, 2, 3, 4, 5].map((day) => ({ day, start: '10:00', end: '19:00' })),
  };
  const now = new Date('2026-12-02T06:00:00Z'); // Wednesday 11:30 IST
  const night = new Date('2026-12-02T16:00:00Z'); // Wednesday 21:30 IST
  const sunday = new Date('2026-12-06T06:00:00Z');
  const copy = (hours: WidgetAiHours, o: Record<string, unknown> = {}) => ({
    handoverMessage: null,
    offlineMessage: null,
    hours,
    ...o,
  });

  it('team hours by weekday and local time', () => {
    expect(withinHours(always, night)).toBe(true);
    expect(withinHours(weekdays, now)).toBe(true);
    expect(withinHours(weekdays, night)).toBe(false);
    expect(withinHours(weekdays, sunday)).toBe(false);
    expect(describeHours(weekdays)).toBe('Mon–Fri 10:00–19:00 (Asia/Kolkata)');
  });

  it('in hours: connecting line plus the ETA from the SLA target (never "budget")', () => {
    expect(
      handoverText(copy(always), { reason: 'customer_requested', now, firstResponseMins: 30 }),
    ).toBe(
      "I'm connecting you with our support team. They can see this conversation, so you won't need to repeat yourself. Our team usually replies within 30 minutes.",
    );
    const busy = handoverText(copy(always), { reason: 'ai_budget', now, firstResponseMins: null });
    expect(busy).toMatch(/^Our assistant can't answer this right now, so/);
    expect(busy).not.toMatch(/budget|usually replies/i);
    expect(
      handoverText(copy(always, { handoverMessage: 'A teammate will be right with you.' }), {
        reason: 'no_kb_match',
        now,
        firstResponseMins: 240,
      }),
    ).toBe('A teammate will be right with you. Our team usually replies within 4 hours.');
  });

  it('out of hours: offline line with the schedule, or the tenant override', () => {
    expect(
      handoverText(copy(weekdays), { reason: 'low_confidence', now: night, firstResponseMins: 30 }),
    ).toBe(
      "Our team is offline right now. We're available Mon–Fri 10:00–19:00 (Asia/Kolkata). Your message is saved and a teammate will reply in this chat when we're back.",
    );
    expect(
      handoverText(copy(weekdays, { offlineMessage: 'Back tomorrow at 10.' }), {
        reason: 'low_confidence',
        now: night,
        firstResponseMins: 30,
      }),
    ).toBe('Back tomorrow at 10.');
  });

  it('durations and the disclosure line', () => {
    expect(formatDuration(1)).toBe('1 minute');
    expect(formatDuration(90)).toBe('90 minutes');
    expect(formatDuration(121)).toBe('3 hours');
    expect(introText('Ava', 'Acme')).toBe(
      "You're chatting with Ava, an AI assistant. It answers from Acme's help articles and can make mistakes. Ask for a person any time.",
    );
  });
});

describe('SLA start (slaStartedAt)', () => {
  const sla = {
    firstResponseDueAt: null,
    resolutionDueAt: null,
    firstResponseBreachedAt: null,
    resolutionBreachedAt: null,
  };
  const createdAt = new Date('2026-12-01T10:00:00Z');
  const handover = new Date('2026-12-01T10:30:00Z');
  const targets = { firstResponseMins: 60, resolutionMins: 480 };

  it('retargets from the handover, not from the chat start', () => {
    const next = retargetSla(
      { sla, status: 'open', firstResponseAt: null, createdAt, slaStartedAt: handover },
      targets,
    );
    expect(next.firstResponseDueAt?.toISOString()).toBe('2026-12-01T11:30:00.000Z');
    expect(next.resolutionDueAt?.toISOString()).toBe('2026-12-01T18:30:00.000Z');
  });

  it('no timers while the AI still answers (null), creation for classic tickets (absent)', () => {
    expect(
      retargetSla(
        { sla, status: 'open', firstResponseAt: null, createdAt, slaStartedAt: null },
        targets,
      ),
    ).toEqual(sla);
    expect(slaStart({ createdAt })).toEqual(createdAt);
    expect(slaStart({ createdAt, slaStartedAt: null })).toBeNull();
  });
});

describe('chat token headroom (AI_CHAT_TOKEN_SHARE of the Groq token budget)', () => {
  const now = () => 5_000;

  it("allows chat until the day's Groq tokens reach the chat share, then refuses", async () => {
    const quotas = new MemoryQuotaStore();
    const ok = chatTokenHeadroom(
      quotas,
      { dailyTokenBudgets: { groq: 1_000 }, chatTokenShare: 0.5 },
      now,
    );
    expect(await ok()).toBe(true);
    await quotas.add('ai:tokens:groq', 86_400_000, 499, now());
    expect(await ok()).toBe(true);
    await quotas.add('ai:tokens:groq', 86_400_000, 1, now());
    expect(await ok()).toBe(false);
  });

  it('counts tokens spent by every purpose, not only chat', async () => {
    const quotas = new MemoryQuotaStore();
    // Drafts and triage share the same counter: spending it elsewhere closes chat first.
    await quotas.add('ai:tokens:groq', 86_400_000, 300, now());
    const ok = chatTokenHeadroom(
      quotas,
      { dailyTokenBudgets: { groq: 1_000 }, chatTokenShare: 0.3 },
      now,
    );
    expect(await ok()).toBe(false);
  });

  it('defaults to half the budget and is open without a token budget', async () => {
    const quotas = new MemoryQuotaStore();
    await quotas.add('ai:tokens:groq', 86_400_000, 500, now());
    expect(await chatTokenHeadroom(quotas, { dailyTokenBudgets: { groq: 1_000 } }, now)()).toBe(
      false,
    );
    expect(await chatTokenHeadroom(quotas, {}, now)()).toBe(true);
  });

  it('parses AI_CHAT_TOKEN_SHARE and rejects values outside (0, 1]', () => {
    const def = parseAiConfig({});
    expect(def.ok && def.config.chatTokenShare).toBe(0.5);
    const set = parseAiConfig({ AI_CHAT_TOKEN_SHARE: '0.25' });
    expect(set.ok && set.config.chatTokenShare).toBe(0.25);
    for (const bad of ['0', '1.5', '-0.1', 'half']) {
      const r = parseAiConfig({ AI_CHAT_TOKEN_SHARE: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issues.join(' ')).toMatch(/AI_CHAT_TOKEN_SHARE/);
    }
  });
});
