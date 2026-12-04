import { describe, expect, it } from 'vitest';
import {
  checkGrounding,
  entailmentPairs,
  joinSentences,
  verdictsForText,
  withFullStop,
} from '../../src/modules/ai/grounding.js';

/*
 * Review follow-ups to the production QA fixes (03-12-2026): what `withFullStop` must leave
 * alone, where citation markers sit, the greeting paragraph and judge verdicts across the added
 * full stop.
 */

describe('withFullStop: text that is already finished (review L3)', () => {
  const unchanged: [string, string][] = [
    ['a trailing emoji', 'Thanks! 🎉'],
    ['an emoji with a variation selector', 'Glad that helped ❤️'],
    ['an emoji with a skin tone', 'Done 👍🏽'],
    ['a flag', 'Shipping to 🇮🇳'],
    ['a keycap', 'Press 1️⃣'],
    ['a CJK comma', '您好，'],
    ['an enumeration comma', '首先、'],
    ['a fullwidth colon', '步骤如下：'],
    ['a fullwidth semicolon', '先打开设置；'],
    ['a stop inside corner brackets', '「退款需要5天。」'],
    ['a stop inside white corner brackets', '『退款需要5天。』'],
    ['a stop inside fullwidth parentheses', '（退款需要5天。）'],
    ['an Armenian full stop', 'Վճարումը վերադարձվում է 5 օրում։'],
    ['an Ethiopic full stop', 'ተመላሽ ገንዘብ በ5 ቀናት ውስጥ ይደርሳል።'],
    ['an Ethiopic question mark', 'ዕቅዱ ዓመታዊ ነው፧'],
    ['an Arabic comma', 'مرحبا،'],
  ];
  for (const [name, text] of unchanged) {
    it(`adds nothing after ${name}`, () => {
      expect(withFullStop(text)).toBe(text);
    });
  }

  const closed: [string, string, string][] = [
    ['a CJK sentence in corner brackets', '请点击「申请退款」', '请点击「申请退款」。'],
    ['a trademark sign (not an emoji)', 'This is part of Resolve™', 'This is part of Resolve™.'],
    ['a digit', 'Refunds arrive in 5', 'Refunds arrive in 5.'],
    ['an Armenian sentence left open', 'Վճարումը վերադարձվում է', 'Վճարումը վերադարձվում է.'],
  ];
  for (const [name, text, expected] of closed) {
    it(`still closes ${name}`, () => {
      expect(withFullStop(text)).toBe(expected);
    });
  }
});

describe('citation markers sit before the final mark in every script (review L3)', () => {
  const SOURCES = [{ n: 1, text: '退款需要5天。 Refunds take 5 days. Վճարումը 5 օրում։' }];
  const body = (sentence: string) =>
    checkGrounding([{ text: sentence, sources: [1] }], SOURCES, '退款 refund 5', {
      verifiedSources: new Set([1]),
      verdicts: new Map([[0, 'supported']]),
    }).body;

  it.each([
    ['退款需要5天。', '退款需要5天 [1]。'],
    ['退款需要5天', '退款需要5天 [1]。'],
    ['退款需要5天！', '退款需要5天 [1]！'],
    ['Refunds take 5 days.', 'Refunds take 5 days [1].'],
    ['Refunds take 5 days', 'Refunds take 5 days [1].'],
    ['Վճարումը 5 օրում։', 'Վճարումը 5 օրում [1]։'],
  ])('%s', (sentence, expected) => {
    expect(body(sentence)).toBe(expected);
  });
});

describe('the greeting paragraph (review L4)', () => {
  it('a chat unit that ends in a comma runs on into the next one', () => {
    expect(
      joinSentences(['If you paid by card,', 'the refund goes back to that card.', 'Thanks']),
    ).toBe('If you paid by card, the refund goes back to that card. Thanks.');
    expect(joinSentences(['Hi Priya,', 'refunds take 5 days'])).toBe(
      'Hi Priya, refunds take 5 days.',
    );
  });

  it('a draft keeps its opening greeting on its own line, and only that line', () => {
    const g = checkGrounding(
      [
        { text: 'Hi Priya,', sources: [] },
        { text: 'Thanks for reaching out,', sources: [] },
        { text: 'happy to help.', sources: [] },
      ],
      [],
      'Hello',
    );
    expect(g.body).toBe('Hi Priya,\n\nThanks for reaching out, happy to help.');
  });
});

describe('judge verdicts survive the added full stop (review M1)', () => {
  // A paraphrase the lexical check cannot support on its own (another language); the judge
  // said it is supported.
  const SOURCES = [
    {
      n: 1,
      text: 'Monthly plans are not refundable. Annual plans can be refunded within 14 days of the first payment.',
    },
  ];
  const CUSTOMER = 'Kann ich meinen Jahresplan erstatten lassen?';
  const OPTS = { verifiedSources: new Set([1]) };
  const sentences = [
    { text: 'Hi Priya,', sources: [] },
    // Left open by the model: the body closes it.
    { text: 'Jahrespläne können innerhalb von 14 Tagen erstattet werden', sources: [1] },
    { text: 'Let me know if anything is unclear.', sources: [] },
  ];

  it('an edit elsewhere in the reply does not turn a judged sentence into an issue', () => {
    const pairs = entailmentPairs(sentences, SOURCES);
    expect(pairs).toHaveLength(1);
    const judged = new Map(pairs.map((p) => [p.index, 'supported' as const]));
    const proposed = checkGrounding(sentences, SOURCES, CUSTOMER, { ...OPTS, verdicts: judged });
    expect(proposed.issues).toEqual([]);
    expect(proposed.body).toContain('erstattet werden [1].');
    // Without the verdict the sentence is held back: the lookup below is what keeps it.
    expect(checkGrounding(sentences, SOURCES, CUSTOMER, OPTS).issues).toHaveLength(1);

    // What the service stores (the claim as the model wrote it) and what the approver sends.
    const stored = pairs.map((p) => ({ text: p.claim, verdict: 'supported' as const }));
    const edited = proposed.body.replace('Hi Priya,', 'Hello Priya,');
    const verdicts = verdictsForText(edited, stored);
    expect([...verdicts.values()]).toEqual(['supported']);
    expect(checkGrounding(edited, SOURCES, CUSTOMER, { ...OPTS, verdicts }).issues).toEqual([]);
  });

  it('a sentence the approver rewrote gets no verdict, and a contradicted one keeps its block', () => {
    const stored = [
      {
        text: 'Annual plans can be refunded within 30 days of the first payment',
        verdict: 'supported' as const,
      },
      { text: 'Refunds are never possible', verdict: 'contradicted' as const },
    ];
    expect(
      verdictsForText(
        'Annual plans can be refunded within 90 days of the first payment [1].',
        stored,
      ).size,
    ).toBe(0);
    expect([...verdictsForText('Refunds are never possible [1].', stored).values()]).toEqual([
      'contradicted',
    ]);
  });
});
