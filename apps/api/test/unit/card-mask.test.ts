import { describe, expect, it } from 'vitest';
import {
  maskHtml,
  maskPaymentCards,
  plausibleCardNumber,
} from '../../src/infra/privacy/card-mask.js';
import { Redactor } from '../../src/modules/ai/privacy/redact.js';
import { serialiseInbound } from '../../src/modules/inbound/email.js';

/*
 * Payment card data at rest (functional audit): full card numbers are masked to the last four
 * and security codes removed before a ticket, message or note is stored; ordinary numbers stay.
 * Card numbers below are the schemes' public test numbers.
 */

describe('card numbers', () => {
  it.each([
    ['4111 1111 1111 1111', '•••• •••• •••• 1111'],
    ['4111-1111-1111-1111', '•••• •••• •••• 1111'],
    ['4111.1111.1111.1111', '•••• •••• •••• 1111'],
    ['4111111111111111', '•••• •••• •••• 1111'],
    ['5555 5555 5555 4444', '•••• •••• •••• 4444'], // Mastercard
    ['2223003122003222', '•••• •••• •••• 3222'], // Mastercard 2-series
    ['3782 822463 10005', '•••• •••• •••• 0005'], // Amex (15)
    ['6011111111111117', '•••• •••• •••• 1117'], // Discover
    ['3530111333300000', '•••• •••• •••• 0000'], // JCB
    ['6521 5000 0000 0006', '•••• •••• •••• 0006'], // RuPay-style 65
  ])('masks %s keeping the last four', (raw, masked) => {
    const r = maskPaymentCards(`My card is ${raw}, please refund it.`);
    expect(r.text).toBe(`My card is ${masked}, please refund it.`);
    expect(r.cards).toBe(1);
    expect(r.text).not.toContain(raw);
  });

  it('masks several cards and counts them', () => {
    const r = maskPaymentCards('Old 4111111111111111\nnew 5555555555554444');
    expect(r).toEqual({
      text: 'Old •••• •••• •••• 1111\nnew •••• •••• •••• 4444',
      cards: 2,
      cvv: 0,
    });
  });

  it('masks a card next to an order label when card words are near', () => {
    const r = maskPaymentCards('For order 12345 I paid with my Visa card 4111 1111 1111 1111');
    expect(r.cards).toBe(1);
    expect(r.text).toContain('•••• •••• •••• 1111');
    expect(r.text).toContain('order 12345');
  });
});

describe('card numbers next to other digits (review H1)', () => {
  it.each([
    ['card 4111111111111111 12/27', 'card •••• •••• •••• 1111 12/27'],
    ['4111 1111 1111 1111 123', '•••• •••• •••• 1111 123'],
    ['4111111111111111 123', '•••• •••• •••• 1111 123'],
    ['5555 5555 5555 4444 0828 737', '•••• •••• •••• 4444 0828 737'],
    ['4111-1111-1111-1111 09/28', '•••• •••• •••• 1111 09/28'],
    ['Paid on 12 4111 1111 1111 1111', 'Paid on 12 •••• •••• •••• 1111'],
    ['qty 2 4111111111111111', 'qty 2 •••• •••• •••• 1111'],
    ['card 4111 1111 1111 1111 12/27 cvv 123', 'card •••• •••• •••• 1111 12/27 cvv •••'],
    ['card number 4111 1111 1111 1111, exp 12/27', 'card number •••• •••• •••• 1111, exp 12/27'],
    ['4111 1111 1111 1111 2222 3333', '•••• •••• •••• 1111 2222 3333'],
  ])('%s', (raw, masked) => {
    const r = maskPaymentCards(raw);
    expect(r.text).toBe(masked);
    expect(r.text).not.toMatch(/4111 ?1111|5555 ?5555/);
  });
});

describe('separators and digit forms (review M4)', () => {
  it.each([
    ['double spaces', '4111  1111  1111  1111'],
    ['tabs', '4111\t1111\t1111\t1111'],
    ['no-break spaces', '4111\u00A01111\u00A01111\u00A01111'],
    ['narrow no-break spaces', '4111\u202F1111\u202F1111\u202F1111'],
    ['a line break inside', 'my card is 4111 1111\n1111 1111'],
    [
      'full-width digits',
      '\uFF14\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11\uFF11',
    ],
    ['an order label nearby', 'order 12345 paid with 4111111111111111'],
    ['an order number label', 'Order #4111111111111111 is late'],
    ['a phone label without card words', 'Phone: call me, number 4111111111111111'],
    ['a ref label', 'ref for my payment is 4111 1111 1111 1111'],
    ['an account label', 'account no 4111111111111111'],
  ])('masks a card with %s', (_label, raw) => {
    const r = maskPaymentCards(raw);
    expect(r.cards).toBe(1);
    expect(r.text).toContain('•••• •••• •••• 1111');
    expect(r.text.replace(/\D/g, '')).not.toMatch(/4111\d*1111\d*1111/);
  });
});

describe('HTML (review M4)', () => {
  it.each([
    [
      'entities',
      '<p>4111&nbsp;1111&nbsp;1111&nbsp;1111</p>',
      '<p>••••&nbsp;••••&nbsp;••••&nbsp;1111</p>',
    ],
    [
      'span splits',
      '<p><span>4111</span> <span>1111</span> <span>1111</span> <span>1111</span></p>',
      '<p><span>••••</span> <span>••••</span> <span>••••</span> <span>1111</span></p>',
    ],
    [
      'inline tags and a CVV',
      '<p>card <b>4111</b>-1111-1111-1111</p><p>CVV: <i>123</i></p>',
      '<p>card <b>••••</b>-••••-••••-1111</p><p>CVV: <i>•••</i></p>',
    ],
    [
      'a digit written as an entity',
      '<p>&#52;111 1111 1111 1111</p>',
      '<p>•••• •••• •••• 1111</p>',
    ],
    [
      'an attribute value',
      '<a title="card 4111 1111 1111 1111" href="https://x.example/?cid=1234">x</a>',
      '<a title="card •••• •••• •••• 1111" href="https://x.example/?cid=1234">x</a>',
    ],
  ])('masks %s, keeping the markup', (_label, html, masked) => {
    expect(maskHtml(html).text).toBe(masked);
  });

  it('leaves ordinary HTML alone', () => {
    const html = '<p>Total 1234 &amp; 5678 on <b>01-12-2026</b></p>';
    expect(maskHtml(html)).toEqual({ text: html, cards: 0, cvv: 0 });
  });
});

describe('false-positive guards', () => {
  it.each([
    ['order number (Luhn-invalid)', 'Order 4111111111111112 has not arrived'],
    [
      'tracking number, no card scheme prefix',
      'Tracking 1Z999AA10123456784 and 9400111202555555555',
    ],
    ['international phone number', 'Call me on +4111111111111111 or +91 98765 43210'],
    ['Indian mobile number', 'My number is 9876543210, call after 5'],
    ['epoch milliseconds', 'event at 1764590400000 failed'],
    ['part of a longer digit run', 'ref 41111111111111110000123'],
    ['a single run longer than any card', 'OD432123456789012345 shipped'],
    ['digit pairs', 'codes 41 11 11 11 11 11 11 11'],
    ['a tracking number right after its label', 'Tracking no: 5105105105105100'],
    ['an IMEI after its label', 'IMEI 4111111111111111'],
    ['an Amazon-style order id', 'Order 402-1234567-1234567'],
    ['a slash-separated date list', 'Paid 4111/1111/1111/1111 times'],
    ['date and amounts', 'Paid 1,499.00 on 01-12-2026 for 3 items'],
    ['short numbers near cvv-like words', 'Your ticket 123 about the CVV field'],
  ])('leaves %s alone', (_label, input) => {
    const r = maskPaymentCards(input);
    expect(r.text).toBe(input);
    expect(r.cards + r.cvv).toBe(0);
  });

  it('knows the issuer prefixes and lengths', () => {
    expect(plausibleCardNumber('4111111111111111')).toBe(true);
    expect(plausibleCardNumber('411111111111111')).toBe(false); // Visa is 13, 16 or 19
    expect(plausibleCardNumber('378282246310005')).toBe(true);
    expect(plausibleCardNumber('3782822463100050')).toBe(false); // Amex is 15
    expect(plausibleCardNumber('9111111111111111')).toBe(false);
    expect(plausibleCardNumber('1234567890123')).toBe(false);
  });
});

describe('security codes', () => {
  it.each([
    ['CVV: 123', 'CVV: •••'],
    ['cvv 123', 'cvv •••'],
    ['CVC2=9876', 'CVC2=••••'],
    ['security code is 456', 'security code is •••'],
    ['the CVV number is 321.', 'the CVV number is •••.'],
    ['Card verification value - 777', 'Card verification value - •••'],
  ])('masks %s', (raw, masked) => {
    const r = maskPaymentCards(raw);
    expect(r.text).toBe(masked);
    expect(r.cvv).toBe(1);
  });

  it('masks card, expiry context and CVV together', () => {
    const r = maskPaymentCards('Card 4111 1111 1111 1111 exp 12/29 cvv 123');
    expect(r.text).toBe('Card •••• •••• •••• 1111 exp 12/29 cvv •••');
    expect(r).toMatchObject({ cards: 1, cvv: 1 });
  });

  it.each([
    ['the CVV on the back is 123', 'the CVV on the back is •••'],
    ['my cvv is 4321', 'my cvv is ••••'],
    ['123 is my CVV', '••• is my CVV'],
    ['the 3 digit code on the back: 123', 'the 3 digit code on the back: •••'],
    ['CID: 4321', 'CID: ••••'],
    ['csc is 987', 'csc is •••'],
  ])('masks the phrasing %s (review L5)', (raw, masked) => {
    expect(maskPaymentCards(raw).text).toBe(masked);
  });

  it.each([
    'https://shop.example/track?cid=1234&x=1',
    '<img src="cid:1234@mail">',
    'Visit CSC 1234 Main Road',
    'the cid 1234 campaign',
  ])('leaves %s alone (review L5)', (raw) => {
    expect(maskPaymentCards(raw)).toEqual({ text: raw, cards: 0, cvv: 0 });
  });

  it('leaves 3-digit numbers without a security-code label alone', () => {
    expect(maskPaymentCards('Room 123, order 456').text).toBe('Room 123, order 456');
  });
});

describe('model prompts', () => {
  it('redact security codes before any provider call', () => {
    const r = new Redactor(true);
    const out = r.redact('My CVV is 123 and the code expires soon', 10_000);
    expect(out).not.toContain('123');
    expect(out).toContain('[SECRET_1]');
  });

  it('send a card masked at rest as a placeholder and restore only its last four', () => {
    const stored = maskPaymentCards('Stop charging 4242 4242 4242 4242 and 378282246310005').text;
    const r = new Redactor(true);
    const out = r.redact(stored, 10_000);
    expect(out).not.toContain('•');
    expect(out).not.toMatch(/4242|0005/);
    expect(out).toContain('[CARD_1]');
    expect(out).toContain('[CARD_2]');
    expect(r.restore('Old card [CARD_1].')).toBe('Old card [card ending 4242].');
    expect(r.restore('Amex [CARD_2].')).toBe('Amex [card ending 0005].');
  });

  it('do not treat a short masked tail as a card (Account •••• 1234)', () => {
    const r = new Redactor(true);
    expect(r.redact('Account •••• 1234 shown in my bank app', 10_000)).toBe(
      'Account •••• 1234 shown in my bank app',
    );
  });

  it('turn raw card numbers next to an expiry or a CVV into placeholders', () => {
    const r = new Redactor(true);
    const out = r.redact(
      'card 4111111111111111 12/27 and 5555\u00A05555\u00A05555\u00A04444',
      10_000,
    );
    expect(out).toBe('card [CARD_1] 12/27 and [CARD_2]');
    expect(r.restore('[CARD_2]')).toBe('[card ending 4444]');
  });

  it('leave bullets and ordinary four-digit numbers alone', () => {
    const r = new Redactor(true);
    const text = '• Step 1 of 2024\n•••• then order 1234';
    expect(r.redact(text, 10_000)).toBe(text);
  });
});

describe('quarantined mail (admin release payload)', () => {
  it('is stored with card data masked', () => {
    const json = serialiseInbound(
      {
        provider: 'postmark',
        messageId: 'q-1@example.com',
        inReplyTo: null,
        references: [],
        from: { address: 'a@example.com', name: null },
        to: [],
        cc: [],
        deliveredTo: [],
        subject: 'Card 4111111111111111',
        text: 'Card 4111 1111 1111 1111 cvv 123',
        html: '<p>4111-1111-1111-1111</p>',
        attachments: [],
        attachmentsOmitted: 0,
        headers: new Map(),
      },
      100_000,
    );
    expect(json).not.toBeNull();
    expect(json).not.toMatch(/4111[ -]?1111[ -]?1111[ -]?1111|cvv 123/);
    expect(json).toContain('•••• •••• •••• 1111');
  });
});
