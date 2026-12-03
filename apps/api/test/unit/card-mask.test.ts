import { describe, expect, it } from 'vitest';
import {
  maskDigitsInPlace,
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

/** Deterministic pseudo-random numbers (mulberry32), so a failure can be replayed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function luhnComplete(body: string): string {
  for (let d = 0; d < 10; d++) {
    const s = `${body}${String(d)}`;
    let sum = 0;
    let dbl = false;
    for (let i = s.length - 1; i >= 0; i--) {
      let x = s.charCodeAt(i) - 48;
      if (dbl) x = x * 2 > 9 ? x * 2 - 9 : x * 2;
      sum += x;
      dbl = !dbl;
    }
    if (sum % 10 === 0) return s;
  }
  return body;
}

describe('digit groups around a card never expose its digits (re-review 2)', () => {
  it.each([
    ['a PIN code on the line before', 'Bengaluru 560092\n4127 6801 5784 9166', '9166'],
    ['a mobile number before', 'call 6230560642 4594 5199 8521 4991', '4991'],
    ['a 5-digit reference starting with 4', 'ref 42995 4810 9085 1181 8474', '8474'],
    ['card words and a PIN code', 'card: Bengaluru 560092\n4127 6801 5784 9166', '9166'],
  ])('%s', (_label, raw, lastFour) => {
    const out = maskPaymentCards(raw).text;
    const card = raw.slice(-19).replace(/\D/g, '');
    expect(out.endsWith(lastFour)).toBe(true);
    expect(out.replace(/\D/g, '')).not.toContain(card.slice(4, 12));
    expect(out).not.toMatch(/\d{4} \d{4} \d{4}$/);
  });

  it('keeps the PIN code or phone number when only the card is card-like', () => {
    expect(maskPaymentCards('Bengaluru 560092\n4127 6801 5784 9166').text).toBe(
      'Bengaluru 560092\n•••• •••• •••• 9166',
    );
  });

  // Re-review 3: every scheme layout, including the shorter-scored ones (Amex 4-4-4-3, 19-digit
  // 4-4-4-4-3), alone or right next to another card.
  const LAYOUTS: readonly { prefix: () => string; len: number; shapes: number[][] }[] = [
    { prefix: () => '4', len: 16, shapes: [[16], [4, 4, 4, 4]] },
    { prefix: () => '4', len: 19, shapes: [[4, 4, 4, 4, 3]] },
    { prefix: () => '62', len: 19, shapes: [[4, 4, 4, 4, 3]] },
    { prefix: () => '5', len: 16, shapes: [[16], [4, 4, 4, 4]] },
    { prefix: () => '37', len: 15, shapes: [[15], [4, 6, 5], [4, 4, 4, 3]] },
    { prefix: () => '36', len: 14, shapes: [[14], [4, 6, 4]] },
    { prefix: () => '6011', len: 16, shapes: [[4, 4, 4, 4]] },
  ];
  const makeCard = (rnd: () => number, pick: <T>(xs: readonly T[]) => T) => {
    const brand = pick(LAYOUTS);
    let body = brand.prefix();
    if (body === '5') body += String(1 + Math.floor(rnd() * 5));
    while (body.length < brand.len - 1) body += String(Math.floor(rnd() * 10));
    const card = luhnComplete(body);
    const shape = pick(brand.shapes);
    const sep = pick([' ', '-', ' ', '  ']);
    let at = 0;
    return shape
      .map((n) => {
        const g = card.slice(at, at + n);
        at += n;
        return g;
      })
      .join(sep);
  };
  const visibleDigits = (out: string, at: number, printed: string) =>
    out.slice(at, at + printed.length).replace(/\D/g, '').length;

  it('property: random Luhn-valid cards between random digit groups show at most 4 of their digits', () => {
    const rnd = prng(20261203);
    const digits = (n: number) =>
      Array.from({ length: n }, () => String(Math.floor(rnd() * 10))).join('');
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const seps = [' ', '\n', '-', '  ', ' ', ' - '];
    let worst = 0;
    let example = '';
    for (let n = 0; n < 4_000; n++) {
      const printed = makeCard(rnd, pick);
      const groups = (k: number) =>
        Array.from({ length: k }, () => digits(3 + Math.floor(rnd() * 8)));
      const before = groups(Math.floor(rnd() * 3));
      const after = groups(Math.floor(rnd() * 3));
      const lead = rnd() < 0.5 ? 'my card details ' : 'please see ';
      const head = `${lead}${before.map((g) => `${g}${pick(seps)}`).join('')}`;
      const text = `${head}${printed}${after.map((g) => `${pick(seps)}${g}`).join('')}`;
      const out = maskDigitsInPlace(text).text;
      const visible = visibleDigits(out, head.length, printed);
      if (visible > worst) {
        worst = visible;
        example = `${JSON.stringify(text)} -> ${JSON.stringify(out)}`;
      }
    }
    expect(worst, example).toBeLessThanOrEqual(4);
  });

  it('property: a word glued after a card never leaves more than its last 4 when it is masked', () => {
    // Round 4: "4341 1967 4705 1353 419thanks" showed "1353 419". A card glued to a word stays
    // whole (documented); once any of it is masked, at most the last four show.
    const rnd = prng(4341);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    let worst = 0;
    let partial = 0;
    let example = '';
    for (let n = 0; n < 4_000; n++) {
      const printed = makeCard(rnd, pick);
      const text = `my card is ${printed}${pick(['thanks', 'abc', 'x', 'INR'])}`;
      const out = maskDigitsInPlace(text).text;
      const visible = visibleDigits(out, 11, printed);
      if (visible === printed.replace(/\D/g, '').length) continue;
      partial++;
      if (visible > worst) {
        worst = visible;
        example = `${JSON.stringify(text)} -> ${JSON.stringify(out)}`;
      }
    }
    expect(partial).toBeGreaterThan(0);
    expect(worst, example).toBeLessThanOrEqual(4);
    expect(maskDigitsInPlace('my card is 4341 1967 4705 1353 419thanks').text).toBe(
      'my card is **** **** **** ***3 419thanks',
    );
  });

  it('property: two cards side by side each show at most 4 of their digits', () => {
    const rnd = prng(31337);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    let worst = 0;
    let example = '';
    for (let n = 0; n < 4_000; n++) {
      const first = makeCard(rnd, pick);
      const second = makeCard(rnd, pick);
      const mid = pick([' ', '\n', ' - ', '  ', ', ', ' and ']);
      const text = `cards ${first}${mid}${second} thanks`;
      const out = maskDigitsInPlace(text).text;
      const visible = Math.max(
        visibleDigits(out, 6, first),
        visibleDigits(out, 6 + first.length + mid.length, second),
      );
      if (visible > worst) {
        worst = visible;
        example = `${JSON.stringify(text)} -> ${JSON.stringify(out)}`;
      }
    }
    expect(worst, example).toBeLessThanOrEqual(4);
  });

  it.each([
    ['a JCB then an Amex 4-4-4-3', 'cards 3588 8826 4896 5395 - 3700 0955 9591 253 thanks'],
    ['a Diners 4-6-4 then an Amex 4-4-4-3', 'cards 3004-245710-3923  3757-1196-7667-618 thanks'],
    ['a card then a 19-digit 4-4-4-4-3', 'cards 3570 2253 3086 9063 - 4842 5391 6923 4917 502'],
  ])('masks both cards: %s (re-review 3)', (_label, raw) => {
    const out = maskDigitsInPlace(raw).text;
    // Each card keeps its last four at most: no run of 5+ clear digits across a card remains.
    expect(out.replace(/[^\d*]/g, '')).not.toMatch(/\d{5}/);
    expect(maskDigitsInPlace(raw).cards).toBeGreaterThanOrEqual(1);
  });
});

describe('ordinary numbers and links stay readable (re-review 2)', () => {
  it.each([
    ['inside a link', 'Pay here: https://pay.example/r/4111111111111111?x=1'],
    ['inside a www link', 'see www.shop.example/order/4111111111111111'],
    ['a mail address', 'write to 4111111111111111@orders.example'],
    ['touching letters (an id)', 'id 01JF8Z5Q6V4111111111111111'],
    ['letters after it', 'ref 4111111111111111XYZ'],
    ['a marketplace order id', 'OD629203631313301171 shipped'],
    ['a Maestro-range number without card words', 'policy 5018000000000009 renewed'],
    ['a 13-digit Visa-range number without card words', 'Docket 4222222222222 closed'],
    ['two 8-digit ids side by side', 'ids 36543578 06671316'],
  ])('leaves %s alone', (_label, raw) => {
    expect(maskPaymentCards(raw)).toEqual({ text: raw, cards: 0, cvv: 0 });
  });

  it.each([
    ['a Maestro card with card words', 'my maestro card 5018000000000009', '0009'],
    ['a Maestro card printed in groups', 'paid with 5018 0000 0000 0009', '0009'],
    ['a 13-digit Visa with card words', 'old visa card 4222222222222', '2222'],
  ])('still masks %s', (_label, raw, lastFour) => {
    const r = maskPaymentCards(raw);
    expect(r.cards).toBe(1);
    expect(r.text.endsWith(lastFour)).toBe(true);
    expect(r.text.replace(/\D/g, '')).toBe(lastFour);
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
    ['a phone label without card words', 'Phone: call me, number 4111111111111111'],
    ['a ref label', 'ref for my payment is 4111 1111 1111 1111'],
    ['card groups right after an account label', 'account no 4111 1111 1111 1111'],
    ['an order label and card words', 'Order #4111111111111111 paid by card'],
  ])('masks a card with %s', (_label, raw) => {
    const r = maskPaymentCards(raw);
    expect(r.cards).toBe(1);
    expect(r.text).toContain('•••• •••• •••• 1111');
    expect(r.text.replace(/\D/g, '')).not.toMatch(/4111\d*1111\d*1111/);
  });
});

describe('re-review 3: labels, glued words, separators and addresses', () => {
  it.each([
    ['after "account"', 'my account 4111111111111111 was charged twice'],
    ['after "Account:"', 'Please update my payment method. Account: 4111111111111111'],
    ['after "Customer ID"', 'Customer ID 4111111111111111'],
    ['after "Ref:"', 'Ref: 4111111111111111 (the number on the front)'],
    ['after "Payment ref"', 'Payment ref 5555555555554444, please refund'],
    ['after "ticket"', 'ticket 4111111111111111'],
    ['after "Order #"', 'Order #4111111111111111'],
    ['an Amex after "ref"', 'ref 378282246310005'],
    ['glued to "card no"', 'card no4111111111111111'],
    ['glued to "cc"', 'cc4111111111111111'],
    ['glued to a following "exp"', 'my visa is 4111 1111 1111 1111exp 12/27'],
    ['glued to a following "cvv"', '4111 1111 1111 1111cvv 123'],
    ['spaced by four spaces', 'card 4111    1111    1111    1111'],
    ['spaced by em dashes', 'card 4111 \u2014 1111 \u2014 1111 \u2014 1111'],
    ['spaced by minus signs', 'card 4111\u22121111\u22121111\u22121111'],
    ['spaced by zero-width spaces', 'card 4111\u200B1111\u200B1111\u200B1111'],
    ['spaced by soft hyphens', 'card 4111\u00AD1111\u00AD1111\u00AD1111'],
    [
      'in full-width digits and ideographic spaces',
      'card \uFF14\uFF11\uFF11\uFF11\u3000\uFF11\uFF11\uFF11\uFF11\u3000\uFF11\uFF11\uFF11\uFF11\u3000\uFF11\uFF11\uFF11\uFF11',
    ],
    ['indented on new lines', 'card 4111\n    1111\n    1111\n    1111'],
    ['before a mail address after a comma', 'card 4111 1111 1111 1111,asha@example.com'],
    ['between comma-separated fields', 'Name:Asha,Card:4111111111111111,Email:asha@example.com'],
    ['after a mail address and a comma', 'x@y.com,4111 1111 1111 1111'],
  ])('masks a card %s', (_label, raw) => {
    const r = maskPaymentCards(raw);
    expect(r.cards).toBe(1);
    expect(r.text).toContain('•••• •••• •••• 1111'.slice(0, 5));
    expect(r.text.replace(/[^0-9\uFF10-\uFF19]/g, '').length).toBeLessThanOrEqual(
      raw.replace(/[^0-9\uFF10-\uFF19]/g, '').length - 11,
    );
  });

  it('masks the CVV glued after the card too', () => {
    expect(maskPaymentCards('4111 1111 1111 1111cvv 123').text).toBe('•••• •••• •••• 1111cvv •••');
  });

  it.each([
    ['the local part of a mail address', 'write to 4111111111111111@orders.example'],
    ['a mail address domain', 'mail asha@4111111111111111.example'],
    ['an identifier glued to other letters', 'casin4111111111111111'],
  ])('leaves %s alone', (_label, raw) => {
    expect(maskPaymentCards(raw).cards).toBe(0);
  });

  it.each([
    [
      'table cells on separate lines',
      '<tr>\n  <td>4111</td>\n  <td>1111</td>\n  <td>1111</td>\n  <td>1111</td>\n</tr>',
    ],
    ['no-break space runs', '<p>4111&nbsp; &nbsp;1111&nbsp; &nbsp;1111&nbsp; &nbsp;1111</p>'],
    [
      'pretty-printed spans',
      '<p>\n    <span>4111</span>\n    <span>1111</span>\n    <span>1111</span>\n    <span>1111</span>\n</p>',
    ],
  ])('masks HTML with %s', (_label, html) => {
    const r = maskHtml(html);
    expect(r.cards).toBe(1);
    expect(r.text.replace(/<[^>]*>|&nbsp;/g, '').replace(/\D/g, '')).toBe('1111');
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

  it('reads a "<" that starts no tag as text (re-review 2)', () => {
    expect(maskHtml('<p>total < 500 rupees, card 4111 1111 1111 1111</p>').text).toBe(
      '<p>total < 500 rupees, card •••• •••• •••• 1111</p>',
    );
  });

  it('leaves links in attributes alone', () => {
    const html = '<a href="https://pay.example/r/4111111111111111">pay</a>';
    expect(maskHtml(html).text).toBe(html);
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
    // Re-review 2: identifier labels right before one digit run, without card words nearby.
    // Re-review 3: an id label keeps only numbers that are no usual-length strong-scheme card.
    ['a 19-digit order number right after its label', 'Order #4111111111111111110 is late'],
    ['a Maestro-range account number right after its label', 'account no 5018000000000009'],
    ['a UTR', 'UTR 4519751685136081 for the refund'],
    ['an HDFC account number', 'A/c no 50100970744055'],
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

  it.each([
    ['double spaces', '••••  ••••  ••••  1111'],
    ['line breaks', '••••\n••••\n••••\n1111'],
    ['indented lines', '••••\n    ••••\n    ••••\n    1111'],
    ['four spaces', '••••    ••••    ••••    1111'],
  ])('send a card masked in place with %s as a placeholder (re-review 3)', (_label, stored) => {
    const out = new Redactor(true).redact(`card ${stored} thanks`, 10_000);
    expect(out).toBe('card [CARD_1] thanks');
  });

  it('send a card masked in place in HTML as a placeholder too', () => {
    const stored = maskHtml('<td>4111111111111111</td>').text;
    expect(stored).toBe('<td>••••••••••••1111</td>');
    const r = new Redactor(true);
    const out = r.redact('card ••••••••••••1111 and ••••\u00A0••••\u00A0••••\u00A04444', 10_000);
    expect(out).toBe('card [CARD_1] and [CARD_2]');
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
        attachments: [
          {
            name: 'card 4111 1111 1111 1111.pdf',
            size: 10,
            contentType: 'application/pdf',
            sha256: null,
          },
        ],
        attachmentsOmitted: 0,
        headers: new Map(),
      },
      100_000,
    );
    expect(json).not.toBeNull();
    expect(json).not.toMatch(/4111[ -]?1111[ -]?1111[ -]?1111|cvv 123/);
    expect(json).toContain('•••• •••• •••• 1111');
    // Attachment names too (the file itself is never copied into the quarantine).
    expect(json).toContain('card •••• •••• •••• 1111.pdf');
  });
});

/*
 * Adversarial input at the size caps (re-review 2: a 200 000-character mail of cards took 54 s,
 * twice per mail). Bounds are generous (a loaded CI machine); the quadratic code missed each one
 * by an order of magnitude. Larger inputs are timed in evals/perf/redos.ts.
 */
describe('linear time on adversarial input (re-review 2)', () => {
  const within = (ms: number, fn: () => unknown) => {
    const t = performance.now();
    fn();
    expect(performance.now() - t).toBeLessThan(ms);
  };

  it('masks a 200 000-character HTML mail of cards', () => {
    const html = '<p>4111111111111111</p>'.repeat(8_700);
    within(3_000, () => {
      const r = maskHtml(html);
      expect(r.cards).toBe(8_700);
    });
  });

  it('reads 220 000 characters of unclosed tags', () => {
    within(3_000, () => maskHtml('<a title="1'.repeat(20_000)));
  });

  it('masks 1 000 000 characters of cards and security codes', () => {
    within(3_000, () => {
      const r = maskPaymentCards('card 4111111111111111 cvv 123 '.repeat(33_000));
      expect(r).toMatchObject({ cards: 33_000, cvv: 33_000 });
    });
  });
});
