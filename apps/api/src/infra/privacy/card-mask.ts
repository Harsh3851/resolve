/**
 * Payment card data at rest (functional audit, PCI DSS 3.3/3.4 spirit): customers paste full card
 * numbers and security codes into tickets, chats and mails. Model prompts were already redacted,
 * but the stored ticket kept the full number and the CVV in plain text, visible to every agent,
 * in exports, webhooks and backups. This masks them before anything is stored:
 *
 * - A primary account number (13-19 digits, optional single space, dash or dot separators) is
 *   masked to `•••• •••• •••• 1111` (last four kept) when it passes the Luhn check AND starts with
 *   an issuer prefix of a real card scheme with a matching length (Visa, Mastercard, Amex,
 *   Discover, JCB, Diners, UnionPay, RuPay, Maestro). Numbers next to an order, invoice, tracking
 *   or phone label are left alone unless card words are near (false-positive guard), as are
 *   numbers starting with `+` (international phone numbers) and parts of longer digit runs.
 * - A card security code (CVV, CVC, CVV2, CID, CSC, "security code") is masked to `•••` when the
 *   label is right before the 3-4 digits.
 *
 * Every pattern is bounded and linear; input is processed as is (no truncation).
 */

export interface CardMaskResult {
  text: string;
  /** Card numbers and security codes masked in this text. */
  cards: number;
  cvv: number;
}

const MASK = '•';

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const between = (n: number, lo: number, hi: number) => n >= lo && n <= hi;

/** Issuer prefix and length of a real card scheme (keeps order ids and tracking numbers out). */
export function plausibleCardNumber(digits: string): boolean {
  const len = digits.length;
  if (len < 13 || len > 19) return false;
  const p2 = Number(digits.slice(0, 2));
  const p3 = Number(digits.slice(0, 3));
  const p4 = Number(digits.slice(0, 4));
  // Visa
  if (digits.startsWith('4')) return len === 13 || len === 16 || len === 19;
  // Mastercard (51-55, 2221-2720)
  if (between(p2, 51, 55) || between(p4, 2221, 2720)) return len === 16;
  // American Express
  if (p2 === 34 || p2 === 37) return len === 15;
  // Diners Club (300-305, 36, 38, 39)
  if (between(p3, 300, 305) || p2 === 36 || p2 === 38 || p2 === 39) {
    return between(len, 14, 19);
  }
  // JCB
  if (between(p4, 3528, 3589)) return between(len, 16, 19);
  // Discover (6011, 644-649, 65), UnionPay (62), RuPay (60, 65, 81, 82, 508)
  if (p4 === 6011 || between(p3, 644, 649) || p2 === 65 || p2 === 62 || p2 === 60) {
    return between(len, 16, 19);
  }
  if (p2 === 81 || p2 === 82 || p3 === 508) return len === 16;
  // Maestro (50, 56-58, 6x already covered above, 67)
  if (p2 === 50 || between(p2, 56, 58) || p2 === 67) return between(len, 13, 19);
  return false;
}

// 13-19 digits with at most one separator between digits; not preceded by a digit or `+`, and not
// followed by another digit (directly or after one separator): never a slice of a longer run.
const PAN = /(?<![\d+])\d(?:[ .-]?\d){12,18}(?![ .-]?\d)/g;
/** Labels of numbers that look like cards but are not, checked just before the number. */
const NOT_A_CARD =
  /\b(?:order|invoice|inv|tracking|track|awb|consignment|shipment|ref|reference|ticket|booking|pnr|phone|tel|mobile|mob|whatsapp|fax|account|acct|a\/c|imei|serial|isbn|gst|gstin)\b[^\n]{0,24}$/i;
/** Card words near the number override the guard ("my card for order 1234 is 4111..."). */
const CARD_WORDS =
  /\b(?:card|visa|master ?card|amex|american express|rupay|discover|maestro|jcb|diners|credit|debit|cc|cvv|cvc|expir\w*|exp)\b/i;
const CVV =
  /\b(cvv2?|cvc2?|cid|csc|cvn|card verification (?:code|value|number)|security code)(\s*(?:no\.?|number|code)?\s*(?:is|was|:|=|#|-)?\s*)(\d{3,4})(?!\d)/gi;

function maskedPan(digits: string): string {
  const groups = Math.ceil((digits.length - 4) / 4);
  return `${`${MASK.repeat(4)} `.repeat(groups)}${digits.slice(-4)}`;
}

/** Masks card numbers (last four kept) and security codes in `text`. */
export function maskPaymentCards(text: string): CardMaskResult {
  if (!/\d{3}/.test(text)) return { text, cards: 0, cvv: 0 };
  let cards = 0;
  let cvv = 0;
  let out = text.replace(PAN, (m: string, offset: number, whole: string) => {
    const digits = m.replace(/\D/g, '');
    if (!plausibleCardNumber(digits) || !luhn(digits)) return m;
    const before = whole.slice(Math.max(0, offset - 40), offset);
    const after = whole.slice(offset + m.length, offset + m.length + 40);
    if (NOT_A_CARD.test(before) && !CARD_WORDS.test(`${before} ${after}`)) return m;
    cards++;
    return maskedPan(digits);
  });
  out = out.replace(CVV, (_m: string, label: string, sep: string, code: string) => {
    cvv++;
    return `${label}${sep}${MASK.repeat(code.length)}`;
  });
  return { text: out, cards, cvv };
}

/** The same masking for optional text (null and undefined pass through). */
export function maskOptional<T extends string | null | undefined>(
  value: T,
): { value: T; cards: number; cvv: number } {
  if (typeof value !== 'string') return { value, cards: 0, cvv: 0 };
  const r = maskPaymentCards(value);
  return { value: r.text as T, cards: r.cards, cvv: r.cvv };
}
