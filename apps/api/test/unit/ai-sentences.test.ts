import { describe, expect, it } from 'vitest';
import { checkGrounding, joinSentences, withFullStop } from '../../src/modules/ai/grounding.js';

/**
 * How cited sentences become one reply text (the widget AI answer and the body of an AI draft).
 * Models leave the items of a `sentences` list open now and then; joined with spaces they ran
 * into each other in production: "... of the first payment To request a refund, go to ...
 * "Request refund" Approved refunds are ..." (production QA finding F3).
 */

describe('withFullStop', () => {
  it('closes an open sentence and never doubles an existing mark', () => {
    expect(withFullStop('Refunds are available within 30 days of the first payment')).toBe(
      'Refunds are available within 30 days of the first payment.',
    );
    for (const done of [
      'Refunds take 5 days.',
      'Is the plan annual?',
      'Your export is ready!',
      'The import is still running…',
      'The steps are...',
      'To request a refund:',
      'Hi Priya,',
      'Open Billing first;',
    ]) {
      expect(withFullStop(done)).toBe(done);
    }
    expect(withFullStop('Refunds take 5 days.  ')).toBe('Refunds take 5 days.');
  });

  it('puts the stop after a closing quote or bracket, leaving the quoted words alone', () => {
    expect(withFullStop('Go to Settings > Billing and select "Request refund"')).toBe(
      'Go to Settings > Billing and select "Request refund".',
    );
    expect(withFullStop('Select ‘Request refund’')).toBe('Select ‘Request refund’.');
    expect(withFullStop('Invoices are monthly (see Billing > Invoices)')).toBe(
      'Invoices are monthly (see Billing > Invoices).',
    );
    expect(withFullStop('Write to [EMAIL_1]')).toBe('Write to [EMAIL_1].');
    // The sentence's own mark sits inside the closing quote or bracket: nothing to add.
    for (const done of [
      'Click “Request refund.”',
      'They asked "Is it refundable?"',
      'Invoices are monthly (see Billing.)',
      "It says 'Done!'",
    ]) {
      expect(withFullStop(done)).toBe(done);
    }
  });

  it('keeps numbers, units and list items as written', () => {
    expect(withFullStop('Credits are 25 % if uptime falls below 99.0 %')).toBe(
      'Credits are 25 % if uptime falls below 99.0 %.',
    );
    expect(withFullStop('- Open Billing')).toBe('- Open Billing');
    expect(withFullStop('2. Select the invoice')).toBe('2. Select the invoice');
    expect(withFullStop('2) Select the invoice')).toBe('2) Select the invoice');
    // A number at the start of a sentence is not a list marker unless "." or ")" follows it.
    expect(withFullStop('14 days is the refund window')).toBe('14 days is the refund window.');
    expect(withFullStop('')).toBe('');
    expect(withFullStop('   ')).toBe('');
  });

  it('uses the full stop of the script, and none where the script has none', () => {
    expect(withFullStop('年間プランは14日以内に返金できます')).toBe(
      '年間プランは14日以内に返金できます。',
    );
    expect(withFullStop('年度方案可在14天内退款。')).toBe('年度方案可在14天内退款。');
    expect(withFullStop('वार्षिक योजना 14 दिनों में वापस की जा सकती है।')).toBe(
      'वार्षिक योजना 14 दिनों में वापस की जा सकती है।',
    );
    expect(withFullStop('Los planes anuales se reembolsan en 14 días')).toBe(
      'Los planes anuales se reembolsan en 14 días.',
    );
    expect(withFullStop('แผนรายปีขอคืนเงินได้ภายใน 14 วัน')).toBe('แผนรายปีขอคืนเงินได้ภายใน 14 วัน');
  });
});

describe('joinSentences', () => {
  it('the production answer reads as three sentences', () => {
    expect(
      joinSentences([
        'Refunds are available within 30 days of the first payment',
        'To request a refund, go to Settings > Billing and select "Request refund"',
        'Approved refunds are returned to the original payment method within 5 business days.',
      ]),
    ).toBe(
      'Refunds are available within 30 days of the first payment. To request a refund, go to Settings > Billing and select "Request refund". Approved refunds are returned to the original payment method within 5 business days.',
    );
  });

  it('leaves properly punctuated sentences exactly as they were joined before', () => {
    const sentences = ['Annual plans are refundable.', 'Is yours annual?', 'Open Billing!'];
    expect(joinSentences(sentences)).toBe(sentences.join(' '));
    expect(joinSentences(['One sentence.'])).toBe('One sentence.');
    expect(joinSentences([])).toBe('');
    expect(joinSentences(['', 'Only this  ', ' '])).toBe('Only this.');
  });

  it('keeps list items on their own lines under the sentence that introduces them', () => {
    expect(
      joinSentences([
        'To request a refund:',
        '1. Open Settings > Billing',
        '2. Select "Request refund"',
        'Refunds take 5 business days',
      ]),
    ).toBe(
      'To request a refund:\n1. Open Settings > Billing\n2. Select "Request refund"\nRefunds take 5 business days.',
    );
    expect(joinSentences(['- Open Billing', '- Select the invoice'])).toBe(
      '- Open Billing\n- Select the invoice',
    );
  });
});

describe('checkGrounding body (AI draft)', () => {
  const SOURCES = [
    { n: 1, text: 'Annual plans can be refunded within 14 days of the first payment.' },
    {
      n: 2,
      text: 'To request a refund, open Billing > Invoices and select "Request refund". Card refunds take 5 to 10 business days.',
    },
  ];
  const VERIFIED = { verifiedSources: new Set([1, 2]) };

  it('closes open sentences, with the citation markers before the stop', () => {
    const g = checkGrounding(
      [
        { text: 'Hi Priya,', sources: [] },
        { text: 'Annual plans can be refunded within 14 days of the first payment', sources: [1] },
        {
          text: 'To request a refund, open Billing > Invoices and select "Request refund"',
          sources: [2],
        },
        { text: 'Card refunds take 5 to 10 business days.', sources: [2] },
      ],
      SOURCES,
      '',
      VERIFIED,
    );
    expect(g.issues).toEqual([]);
    expect(g.body).toBe(
      'Hi Priya,\n\nAnnual plans can be refunded within 14 days of the first payment [1]. To request a refund, open Billing > Invoices and select "Request refund" [2]. Card refunds take 5 to 10 business days [2].',
    );
  });

  it('adds nothing after a sentence that ends inside its closing quote', () => {
    const g = checkGrounding(
      [
        {
          text: 'To request a refund, open Billing > Invoices and select “Request refund.”',
          sources: [2],
        },
        { text: 'Card refunds take 5 to 10 business days', sources: [2] },
      ],
      [
        {
          n: 2,
          text: 'To request a refund, open Billing > Invoices and select “Request refund.” Card refunds take 5 to 10 business days.',
        },
      ],
      '',
      { verifiedSources: new Set([2]) },
    );
    expect(g.issues).toEqual([]);
    expect(g.body).toBe(
      'To request a refund, open Billing > Invoices and select “Request refund.” [2] Card refunds take 5 to 10 business days [2].',
    );
  });

  it('a free-text reply that was already punctuated keeps its body', () => {
    const g = checkGrounding(
      'Hi Sam, thanks for reaching out. Card refunds take 5 to 10 business days [2]. Let us know if you need anything else.',
      SOURCES,
      '',
      VERIFIED,
    );
    expect(g.body).toBe(
      'Hi Sam, thanks for reaching out. Card refunds take 5 to 10 business days [2]. Let us know if you need anything else.',
    );
  });
});
