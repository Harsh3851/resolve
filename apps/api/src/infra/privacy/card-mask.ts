/**
 * Payment card data at rest (functional audit, PCI DSS 3.3/3.4 spirit): customers paste full card
 * numbers and security codes into tickets, chats and mails. Model prompts were already redacted,
 * but the stored ticket kept the full number and the CVV in plain text, visible to every agent,
 * in exports, webhooks and backups. This masks them before anything is stored:
 *
 * - Primary account numbers: the text is cut into digit groups (ASCII or full-width digits)
 *   joined by a card-style separator: up to three spaces, tabs or no-break spaces (U+00A0,
 *   U+2007, U+2009, U+202F), a dash or dot with optional spaces, or one line break. Every window
 *   of whole groups with 13-19 digits (each group 3+ digits) is tried; the longest window that
 *   passes the Luhn check AND has the issuer prefix and length of a real card scheme (Visa,
 *   Mastercard, Amex, Discover, JCB, Diners, UnionPay, RuPay, Maestro) is masked to
 *   `•••• •••• •••• 1111` (last four kept). Digits around it (an expiry, a CVV, a quantity) never
 *   stop a card from being found. Not masked: a single run of more than 19 digits, a number that
 *   starts with `+` (international phone numbers), and a number right after a shipment or
 *   product identifier label ("tracking no: ...", "IMEI ...") unless card words are near.
 * - Card security codes after a label (CVV, CVC, CVV2, CID, CSC, CVN, "security code", "3 digit
 *   code"), also as "the CVV on the back is 123" or "123 is my CVV": masked to `•••`. The
 *   ambiguous labels CID and CSC need an explicit separator (":", "=", "is"), and a label inside a
 *   URL parameter or a mail content id (`?cid=1234`, `cid:1234@mail`) is not a code.
 * - HTML (`maskHtml`): entities are decoded and tags treated as zero-width (block tags as a line
 *   break), so `4111&nbsp;1111...` and `<span>4111</span> <span>1111</span>...` are found; the
 *   digits of a match are replaced in place, so the markup stays intact.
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

/** ASCII and full-width digits (U+FF10-U+FF19). */
const DIGIT_RUN = /[0-9\uFF10-\uFF19]+/g;
/** What may join two digit groups of one card number (bounded: at most a few characters). */
const GROUP_SEP =
  /^(?:[ \t\u00A0\u2007\u2009\u202F]{1,3}|[ \t\u00A0\u202F]?[-.\u2010-\u2013][ \t\u00A0\u202F]?|[ \t\u00A0]{0,2}\r?\n[ \t\u00A0]{0,2})$/;
/**
 * Identifiers that are often 13-19 digits and not cards, only when the label is RIGHT before the
 * number ("tracking no: 5105...", "IMEI 4901..."). Order, reference, phone and account labels are
 * not here: a Luhn-valid number with a card issuer prefix next to them is still masked.
 */
const NOT_A_CARD =
  /\b(?:tracking|track|awb|consignment|shipment|imei|serial|isbn|ean|upc|barcode)\s*(?:no\.?|number|id|code)?\s*[:#-]?\s*$/i;
/** Card words near the number override the label guard ("card for tracking ... 4111..."). */
const CARD_WORDS =
  /\b(?:card|visa|master ?card|amex|american express|rupay|discover|maestro|jcb|diners|credit|debit|cc|cvv|cvc|expir\w*|exp)\b/i;

const CVV_SEP = String.raw`\s*(?:(?:is|was)\b\s*|[:=#-]\s*)`;
const CVV_FILLER = String.raw`(?:\s+(?:no\.?|number|code))?(?:\s+(?:on|at)\s+(?:the\s+)?(?:back|reverse|rear)(?:\s+of\s+(?:the\s+|my\s+)?card)?)?`;
const CVV_CLEAR = String.raw`cvv2?|cvc2?|cvn|card verification (?:code|value|number)|security code|(?:3|4|three|four)[- ]digit (?:security )?code`;
/**
 * Label then 3-4 digits. A label inside a URL or a mail content id is not a code (`?cid=`,
 * `/cvv/`, `cid:1234@`); CID and CSC need an explicit separator ("CSC 1234 Main Road" is a
 * service centre). Groups: 1 label + separator, 2 code.
 */
const CVV = new RegExp(
  String.raw`(?<![\w?&=/.:@-])((?:(?:${CVV_CLEAR})${CVV_FILLER}(?:${CVV_SEP}|\s*)|(?:cid|csc)${CVV_FILLER}${CVV_SEP}))(\d{3,4})(?![\d@\w]|\.\w)`,
  'gi',
);
/** "123 is my CVV". Groups: 1 code, 2 rest. */
const CVV_BEFORE = new RegExp(
  String.raw`(?<![\w.,/-])(\d{3,4})(\s+(?:is|was)\s+(?:my|the)\s+(?:${CVV_CLEAR}|cid|csc)\b)`,
  'gi',
);

/** A span of `text` to mask: a card number (last four kept) or a security code. */
interface MaskSpan {
  start: number;
  end: number;
  kind: 'pan' | 'cvv';
  digits: string;
}

const asciiDigits = (s: string) =>
  s.replace(/[\uFF10-\uFF19]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));

/** Card numbers in `text` (indices into `text`). */
function findPans(text: string): MaskSpan[] {
  const groups: { start: number; end: number; digits: string }[] = [];
  for (const m of text.matchAll(DIGIT_RUN)) {
    groups.push({ start: m.index, end: m.index + m[0].length, digits: asciiDigits(m[0]) });
  }
  const spans: MaskSpan[] = [];
  let i = 0;
  while (i < groups.length) {
    let best = -1;
    let digits = '';
    for (let j = i; j < groups.length; j++) {
      const g = groups[j];
      if (!g || g.digits.length < 3) break;
      if (j > i) {
        const prev = groups[j - 1];
        if (!prev || !GROUP_SEP.test(text.slice(prev.end, g.start))) break;
      }
      digits += g.digits;
      if (digits.length > 19) break;
      if (digits.length >= 13 && plausibleCardNumber(digits) && luhn(digits)) best = j;
    }
    const first = groups[i];
    const last = best >= 0 ? groups[best] : undefined;
    if (first && last && text[first.start - 1] !== '+') {
      const all = groups
        .slice(i, best + 1)
        .map((g) => g.digits)
        .join('');
      const before = text.slice(Math.max(0, first.start - 40), first.start);
      const after = text.slice(last.end, last.end + 40);
      if (!NOT_A_CARD.test(before) || CARD_WORDS.test(`${before} ${after}`)) {
        spans.push({ start: first.start, end: last.end, kind: 'pan', digits: all });
        i = best + 1;
        continue;
      }
    }
    i++;
  }
  return spans;
}

/** Security codes in `text`, outside the given card spans. */
function findCvvs(text: string, pans: readonly MaskSpan[]): MaskSpan[] {
  const out: MaskSpan[] = [];
  const free = (s: number, e: number) => pans.every((p) => e <= p.start || s >= p.end);
  for (const m of text.matchAll(CVV)) {
    const [, label = '', code = ''] = m;
    const start = m.index + label.length;
    if (free(start, start + code.length)) {
      out.push({ start, end: start + code.length, kind: 'cvv', digits: code });
    }
  }
  for (const m of text.matchAll(CVV_BEFORE)) {
    const code = m[1] ?? '';
    if (free(m.index, m.index + code.length) && !out.some((o) => o.start === m.index)) {
      out.push({ start: m.index, end: m.index + code.length, kind: 'cvv', digits: code });
    }
  }
  return out;
}

function findSpans(text: string): MaskSpan[] {
  if (!/[0-9\uFF10-\uFF19]{3}/.test(text)) return [];
  const pans = findPans(text);
  return [...pans, ...findCvvs(text, pans)].sort((a, b) => a.start - b.start);
}

function maskedPan(digits: string): string {
  const groups = Math.ceil((digits.length - 4) / 4);
  return `${`${MASK.repeat(4)} `.repeat(groups)}${digits.slice(-4)}`;
}

const count = (spans: readonly MaskSpan[], kind: MaskSpan['kind']) =>
  spans.filter((s) => s.kind === kind).length;

/** Masks card numbers (last four kept) and security codes in `text`. */
export function maskPaymentCards(text: string): CardMaskResult {
  const spans = findSpans(text);
  if (spans.length === 0) return { text, cards: 0, cvv: 0 };
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start);
    out += s.kind === 'pan' ? maskedPan(s.digits) : MASK.repeat(s.digits.length);
    at = s.end;
  }
  out += text.slice(at);
  return { text: out, cards: count(spans, 'pan'), cvv: count(spans, 'cvv') };
}

/** The same masking for optional text (null and undefined pass through). */
export function maskOptional<T extends string | null | undefined>(
  value: T,
): { value: T; cards: number; cvv: number } {
  if (typeof value !== 'string') return { value, cards: 0, cvv: 0 };
  const r = maskPaymentCards(value);
  return { value: r.text as T, cards: r.cards, cvv: r.cvv };
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: '\u00A0',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  thinsp: '\u2009',
  ensp: ' ',
  emsp: ' ',
  ndash: '\u2013',
  hyphen: '-',
};
const BLOCK_TAG = /^<\/?(?:br|p|div|li|tr|td|th|h[1-6]|blockquote|pre|ul|ol|table|hr)\b/i;
const ENTITY = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/;

/**
 * Masks card numbers and security codes in sanitised HTML. The visible text (entities decoded,
 * inline tags zero-width, block tags a line break) is searched; each matched digit is replaced
 * in the markup itself (a digit written as an entity is replaced whole) by `mask`, keeping the
 * last four digits of a card. Attribute values are masked as plain text.
 */
export function maskHtml(html: string, mask = MASK): CardMaskResult {
  if (!/[0-9\uFF10-\uFF19]|&#/.test(html)) return { text: html, cards: 0, cvv: 0 };
  // Visible text with, per character, its [start, end) in the markup (-1: synthetic break).
  let visible = '';
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  while (i < html.length) {
    const c = html[i] ?? '';
    if (c === '<') {
      const close = html.indexOf('>', i);
      const end = close === -1 ? html.length : close + 1;
      // Adjacent block tags (`</p><p>`) are one line break, as in the plain text.
      if (BLOCK_TAG.test(html.slice(i, Math.min(end, i + 12))) && from[from.length - 1] !== -1) {
        visible += '\n';
        from.push(-1);
        to.push(-1);
      }
      i = end;
      continue;
    }
    if (c === '&') {
      const m = ENTITY.exec(html.slice(i, i + 12));
      if (m) {
        const code = m[1] ? Number(m[1]) : m[2] ? parseInt(m[2], 16) : undefined;
        const ch =
          code !== undefined && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : (NAMED_ENTITIES[(m[3] ?? '').toLowerCase()] ?? m[0]);
        // One visible character per entity (astral code points are never digits: '?' holds them).
        visible += ch.length === 1 ? ch : '?';
        from.push(i);
        to.push(i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    visible += c;
    from.push(i);
    to.push(i + 1);
    i++;
  }
  const spans = findSpans(visible);
  // Markup positions to replace with a mask character, right to left.
  const edits: [number, number][] = [];
  for (const s of spans) {
    const digitAt: number[] = [];
    for (let k = s.start; k < s.end; k++)
      if (/[0-9\uFF10-\uFF19]/.test(visible[k] ?? '')) digitAt.push(k);
    const keep = s.kind === 'pan' ? 4 : 0;
    for (const k of digitAt.slice(0, digitAt.length - keep)) {
      const a = from[k] ?? -1;
      const b = to[k] ?? -1;
      if (a >= 0 && b > a) edits.push([a, b]);
    }
  }
  edits.sort((x, y) => y[0] - x[0]);
  let out = html;
  for (const [a, b] of edits) out = `${out.slice(0, a)}${mask}${out.slice(b)}`;
  // Attribute values (title, alt): masked as plain text.
  let attrCards = 0;
  let attrCvv = 0;
  out = out.replace(/<[^>]*>/g, (tag) =>
    tag.replace(
      /(=\s*")([^"]*)(")|(=\s*')([^']*)(')/g,
      (
        whole: string,
        q1?: string,
        v1?: string,
        e1?: string,
        q2?: string,
        v2?: string,
        e2?: string,
      ) => {
        const value = v1 ?? v2 ?? '';
        // A custom mask (raw mail, latin1) keeps lengths and stays ASCII.
        const r = mask === MASK ? maskPaymentCards(value) : maskDigitsInPlace(value, mask);
        if (r.text === value) return whole;
        attrCards += r.cards;
        attrCvv += r.cvv;
        return `${q1 ?? q2 ?? ''}${r.text}${e1 ?? e2 ?? ''}`;
      },
    ),
  );
  return {
    text: out,
    cards: count(spans, 'pan') + attrCards,
    cvv: count(spans, 'cvv') + attrCvv,
  };
}

/** `maskHtml` for optional HTML (null and undefined pass through). */
export function maskOptionalHtml<T extends string | null | undefined>(
  value: T,
): { value: T; cards: number; cvv: number } {
  if (typeof value !== 'string') return { value, cards: 0, cvv: 0 };
  const r = maskHtml(value);
  return { value: r.text as T, cards: r.cards, cvv: r.cvv };
}

/**
 * Replaces each card number found in `text` with `replace(digits)` (the prompt redactor turns
 * them into placeholders, so texts stored before masking existed never reach a provider).
 */
export function replaceCardNumbers(text: string, replace: (digits: string) => string): string {
  if (!/[0-9\uFF10-\uFF19]{3}/.test(text)) return text;
  let out = '';
  let at = 0;
  for (const s of findPans(text)) {
    out += text.slice(at, s.start) + replace(s.digits);
    at = s.end;
  }
  return out + text.slice(at);
}

/**
 * Length-preserving masking for byte-oriented text (a raw MIME message read as latin1): every
 * digit of a card number except the last four, and every digit of a security code, becomes
 * `mask` (one ASCII character), so offsets, line lengths and the charset stay valid.
 */
export function maskDigitsInPlace(text: string, mask = '*'): CardMaskResult {
  const spans = findSpans(text);
  if (spans.length === 0) return { text, cards: 0, cvv: 0 };
  // Span offsets are code-unit indices, so the text is split by code unit.
  const chars = text.split('');
  for (const s of spans) {
    const at: number[] = [];
    for (let k = s.start; k < s.end; k++) if (/[0-9]/.test(chars[k] ?? '')) at.push(k);
    for (const k of at.slice(0, at.length - (s.kind === 'pan' ? 4 : 0))) chars[k] = mask;
  }
  return { text: chars.join(''), cards: count(spans, 'pan'), cvv: count(spans, 'cvv') };
}

/** The security-code pattern, shared with the prompt redactor (ai/privacy/redact.ts). */
export const SECURITY_CODE_PATTERN = CVV;
export const SECURITY_CODE_BEFORE_PATTERN = CVV_BEFORE;
