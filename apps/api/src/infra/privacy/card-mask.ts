/**
 * Payment card data at rest (functional audit, PCI DSS 3.3/3.4 spirit): customers paste full card
 * numbers and security codes into tickets, chats and mails. Model prompts were already redacted,
 * but the stored ticket kept the full number and the CVV in plain text, visible to every agent,
 * in exports, webhooks and backups. This masks them before anything is stored:
 *
 * - Primary account numbers: the text is cut into digit groups (ASCII or full-width digits)
 *   joined by a card-style separator: up to three spaces, tabs or no-break spaces (U+00A0,
 *   U+2007, U+2009, U+202F), a dash or dot with optional spaces, or one line break. Every window
 *   of whole groups with 13-19 digits (each group 3+ digits) that passes the Luhn check AND has
 *   the issuer prefix and length of a real card scheme (Visa, Mastercard, Amex, Discover, JCB,
 *   Diners, UnionPay, RuPay, Maestro) is a candidate. Overlapping candidates are resolved
 *   together (re-review 2): the ones printed like a card (one run, 4-4-4-4, 4-6-5, 4-6-4) win
 *   over other groupings, and the union of the winners is masked keeping only the last four
 *   digits of the rightmost one, so a PIN code or a phone number in front of a card can never
 *   capture its first digits and leave the rest in clear. Digits around a card (an expiry, a
 *   CVV, a quantity) never stop it from being found.
 * - Not masked (an order number or a link matters to the agent): a number touching letters
 *   (`OD1234...`, ULIDs), inside a link or a mail address, after `+` (phone numbers), right after
 *   an identifier label (order, account, A/c, UTR, ref, invoice, tracking, IMEI...) unless card
 *   words are near or it is printed in card groups; Maestro and 13-digit Visa numbers, and
 *   groupings no card uses, only with card words near (Maestro also when printed 4-4-4-4).
 * - Card security codes after a label (CVV, CVC, CVV2, CID, CSC, CVN, "security code", "3 digit
 *   code"), also as "the CVV on the back is 123" or "123 is my CVV": masked to `•••`. The
 *   ambiguous labels CID and CSC need an explicit separator (":", "=", "is"), and a label inside a
 *   URL parameter or a mail content id (`?cid=1234`, `cid:1234@mail`) is not a code.
 * - HTML (`maskHtml`): entities are decoded and tags treated as zero-width (block tags as a line
 *   break), so `4111&nbsp;1111...` and `<span>4111</span> <span>1111</span>...` are found; the
 *   digits of a match are replaced in place, so the markup stays intact. A `<` that does not
 *   start a tag (`total < 500`) is text.
 *
 * Every pattern is bounded and every pass linear in the input (re-review 2: no per-match string
 * rebuilds or rescans); input is processed as is (no truncation).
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

/**
 * Card scheme of a digit string by issuer prefix and length: 'strong', 'weak' (Maestro and
 * 13-digit Visa: their ranges and lengths also fit many account and reference numbers) or null.
 */
function cardScheme(digits: string, len = digits.length): 'strong' | 'weak' | null {
  if (len < 13 || len > 19) return null;
  const d = (k: number) => digits.charCodeAt(k) - 48;
  const p2 = d(0) * 10 + d(1);
  const p3 = p2 * 10 + d(2);
  const p4 = p3 * 10 + d(3);
  // Visa
  if (d(0) === 4) {
    if (len === 13) return 'weak';
    return len === 16 || len === 19 ? 'strong' : null;
  }
  // Mastercard (51-55, 2221-2720)
  if (between(p2, 51, 55) || between(p4, 2221, 2720)) return len === 16 ? 'strong' : null;
  // American Express
  if (p2 === 34 || p2 === 37) return len === 15 ? 'strong' : null;
  // Diners Club (300-305, 36, 38, 39)
  if (between(p3, 300, 305) || p2 === 36 || p2 === 38 || p2 === 39) {
    return between(len, 14, 19) ? 'strong' : null;
  }
  // JCB
  if (between(p4, 3528, 3589)) return between(len, 16, 19) ? 'strong' : null;
  // Discover (6011, 644-649, 65), UnionPay (62), RuPay (60, 65, 81, 82, 508)
  if (p4 === 6011 || between(p3, 644, 649) || p2 === 65 || p2 === 62 || p2 === 60) {
    return between(len, 16, 19) ? 'strong' : null;
  }
  if (p2 === 81 || p2 === 82 || p3 === 508) return len === 16 ? 'strong' : null;
  // Maestro (50, 56-58, 6x already covered above, 67)
  if (p2 === 50 || between(p2, 56, 58) || p2 === 67) return between(len, 13, 19) ? 'weak' : null;
  return null;
}

/** Issuer prefix and length of a real card scheme (keeps order ids and tracking numbers out). */
export function plausibleCardNumber(digits: string): boolean {
  return /^\d+$/.test(digits) && cardScheme(digits) !== null;
}

/** ASCII and full-width digits (U+FF10-U+FF19). */
const isDigit = (c: number) => (c >= 48 && c <= 57) || (c >= 0xff10 && c <= 0xff19);
/** What may join two digit groups of one card number (bounded: at most a few characters). */
const GROUP_SEP =
  /^(?:[ \t\u00A0\u2007\u2009\u202F]{1,3}|[ \t\u00A0\u202F]?[-.\u2010-\u2013][ \t\u00A0\u202F]?|[ \t\u00A0]{0,2}\r?\n[ \t\u00A0]{0,2})$/;
/** The longest separator GROUP_SEP accepts. */
const MAX_SEP = 7;
/**
 * Identifier labels RIGHT before the number ("tracking no: 5105...", "Order #4024...", "A/c no
 * 5010...", "UTR 4519..."): such numbers are often 13-19 digits and Luhn-valid by chance.
 */
const NOT_A_CARD =
  /(?:^|[^\p{L}\p{N}])(?:tracking|track|awb|consignment|shipment|imei|serial|isbn|ean|upc|barcode|order|account|acct|a\/c|utr|rrn|ref|reference|txn|transaction|invoice|booking|pnr|policy|customer|ticket)\s*(?:no\.?|number|num|id|code)?\s*[:#.-]?\s*$/iu;
/** Card words near the number override the label guard ("card for tracking ... 4111..."). */
const CARD_WORDS =
  /\b(?:card|visa|master ?card|amex|american express|rupay|discover|maestro|jcb|diners|credit|debit|cc|cvv|cvc|expir\w*|exp)\b/i;
/** A letter (any script) or underscore touching a digit run: part of a word or an identifier. */
const WORD_CHAR = /[\p{L}\p{M}_]/u;
const isWordChar = (ch: string) => {
  const c = ch.charCodeAt(0);
  if (c < 128) return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
  return WORD_CHAR.test(ch);
};
const CONTEXT_CHARS = 40;
/** How far back and ahead a link or mail address around a number is looked for. */
const TOKEN_CHARS = 200;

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

/** A candidate card number: groups `i`..`j` (inclusive) and how card-like its grouping is. */
interface Window {
  i: number;
  j: number;
  score: number;
}

const asciiDigits = (s: string) =>
  /[\uFF10-\uFF19]/.test(s)
    ? s.replace(/[\uFF10-\uFF19]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    : s;

/**
 * How card-like a grouping is: 2 for one run or the printed layouts (4-4-4-4, Amex 4-6-5,
 * Diners 4-6-4), 1 for fours with a shorter last group (4-4-4-3, 4-4-4-4-3), 0 otherwise.
 */
function shapeScore(lens: readonly number[]): number {
  if (lens.length === 1) return 2;
  const shape = lens.join('-');
  if (shape === '4-4-4-4' || shape === '4-6-5' || shape === '4-6-4') return 2;
  const last = lens[lens.length - 1] ?? 0;
  if (lens.slice(0, -1).every((n) => n === 4) && (last === 3 || last === 4)) return 1;
  return 0;
}

/** Whether `start`..`end` sits in a link or a mail address (its whitespace-free token). */
const isSpace = (c: number) => c <= 32 || c === 0xa0 || c === 0x2028 || c === 0x3000;

function inLinkOrAddress(text: string, start: number, end: number): boolean {
  let a = start;
  const minA = Math.max(0, start - TOKEN_CHARS);
  while (a > minA && !isSpace(text.charCodeAt(a - 1))) a--;
  let b = end;
  const maxB = Math.min(text.length, end + TOKEN_CHARS);
  while (b < maxB && !isSpace(text.charCodeAt(b))) b++;
  const before = text.slice(a, start);
  return /:\/\/|^www\./i.test(before) || before.includes('@') || text.slice(end, b).includes('@');
}

/** Card numbers in `text` (indices into `text`), sorted and non-overlapping. */
function findPans(text: string): MaskSpan[] {
  // Digit groups as parallel arrays (no per-group objects or strings: 15 MB raw mails).
  const gStart: number[] = [];
  const gEnd: number[] = [];
  for (let k = 0; k < text.length; k++) {
    if (!isDigit(text.charCodeAt(k))) continue;
    gStart.push(k);
    while (k < text.length && isDigit(text.charCodeAt(k))) k++;
    gEnd.push(k);
  }
  const groupCount = gStart.length;
  const len = (g: number) => (gEnd[g] ?? 0) - (gStart[g] ?? 0);
  const digitsOf = (i: number, j: number) => {
    let out = '';
    for (let g = i; g <= j; g++) out += text.slice(gStart[g], gEnd[g]);
    return asciiDigits(out);
  };
  // joins(g): group g continues group g - 1 (a card separator between them).
  const joins = (g: number) => {
    const a = gEnd[g - 1];
    const b = gStart[g];
    if (a === undefined || b === undefined || b - a > MAX_SEP) return false;
    return GROUP_SEP.test(text.slice(a, b));
  };
  const near = (i: number, j: number) => {
    const s = gStart[i] ?? 0;
    const e = gEnd[j] ?? 0;
    return `${text.slice(Math.max(0, s - CONTEXT_CHARS), s)} ${text.slice(e, e + CONTEXT_CHARS)}`;
  };

  const windows: Window[] = [];
  let joined = groupCount > 0 && joins(1);
  for (let i = 0; i < groupCount; i++) {
    const nextJoined = i + 2 < groupCount && joins(i + 2);
    const start = gStart[i] ?? 0;
    if (len(i) < 3) {
      joined = nextJoined;
      continue;
    }
    const before = text[start - 1] ?? '';
    // Part of a word or an identifier, or an international phone number.
    if (before === '+' || isWordChar(before)) {
      joined = nextJoined;
      continue;
    }
    // The issuer prefix needs the first four digits (the first group may have three).
    const head = digitsOf(i, len(i) >= 4 || !joined ? i : i + 1).slice(0, 4);
    let total = 0;
    const lens: number[] = [];
    for (let j = i; j < groupCount; j++) {
      if (len(j) < 3 || (j > i && !(j === i + 1 ? joined : joins(j)))) break;
      total += len(j);
      lens.push(len(j));
      if (total > 19) break;
      if (total < 13 || head.length < 4) continue;
      const scheme = cardScheme(head, total);
      if (!scheme) continue;
      const end = gEnd[j] ?? 0;
      if (!luhn(digitsOf(i, j))) continue;
      if (isWordChar(text[end] ?? '')) continue;
      if (inLinkOrAddress(text, start, end)) continue;
      const score = shapeScore(lens);
      let words: boolean | undefined;
      const cardWords = () => (words ??= CARD_WORDS.test(near(i, j)));
      const printed = score === 2 && lens.length > 1;
      // Groupings no card uses, Maestro and 13-digit Visa: only with card words near.
      if ((score === 0 || (scheme === 'weak' && lens.join('-') !== '4-4-4-4')) && !cardWords()) {
        continue;
      }
      const label = text.slice(Math.max(0, start - CONTEXT_CHARS), start);
      if (!printed && NOT_A_CARD.test(label) && !cardWords()) continue;
      windows.push({ i, j, score });
    }
    joined = nextJoined;
  }

  // Overlapping candidates are one decision: the most card-like win, their union is masked.
  const spans: MaskSpan[] = [];
  const overlapping = (list: readonly Window[], from: number) => {
    let end = list[from]?.j ?? 0;
    let k = from + 1;
    for (; k < list.length; k++) {
      const w = list[k];
      if (!w || w.i > end) break;
      end = Math.max(end, w.j);
    }
    return { end, next: k };
  };
  let c = 0;
  while (c < windows.length) {
    const { next } = overlapping(windows, c);
    const component = windows.slice(c, next);
    const best = component.reduce((m, w) => Math.max(m, w.score), 0);
    const picked = component.filter((w) => w.score === best);
    let p = 0;
    while (p < picked.length) {
      const first = picked[p]?.i ?? 0;
      const run = overlapping(picked, p);
      spans.push({
        start: gStart[first] ?? 0,
        end: gEnd[run.end] ?? 0,
        kind: 'pan',
        digits: digitsOf(first, run.end),
      });
      p = run.next;
    }
    c = next;
  }
  return spans;
}

/** Security codes in `text`, outside the given (sorted) card spans. */
function findCvvs(text: string, pans: readonly MaskSpan[]): MaskSpan[] {
  // Matches come in ascending order, so one pointer sweeps the card spans (linear).
  const sweep = () => {
    let p = 0;
    return (s: number, e: number) => {
      while (p < pans.length && (pans[p]?.end ?? 0) <= s) p++;
      const next = pans[p];
      return !next || next.start >= e;
    };
  };
  const out: MaskSpan[] = [];
  const starts = new Set<number>();
  let free = sweep();
  for (const m of text.matchAll(CVV)) {
    const [, label = '', code = ''] = m;
    const start = m.index + label.length;
    if (free(start, start + code.length)) {
      out.push({ start, end: start + code.length, kind: 'cvv', digits: code });
      starts.add(start);
    }
  }
  const before: MaskSpan[] = [];
  free = sweep();
  for (const m of text.matchAll(CVV_BEFORE)) {
    const code = m[1] ?? '';
    if (free(m.index, m.index + code.length) && !starts.has(m.index)) {
      before.push({ start: m.index, end: m.index + code.length, kind: 'cvv', digits: code });
    }
  }
  return mergeSorted(out, before);
}

function mergeSorted(a: readonly MaskSpan[], b: readonly MaskSpan[]): MaskSpan[] {
  if (b.length === 0) return [...a];
  if (a.length === 0) return [...b];
  const out: MaskSpan[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    if (x && (!y || x.start <= y.start)) {
      out.push(x);
      i++;
    } else if (y) {
      out.push(y);
      j++;
    }
  }
  return out;
}

function findSpans(text: string): MaskSpan[] {
  if (!/[0-9\uFF10-\uFF19]{3}/.test(text)) return [];
  const pans = findPans(text);
  return mergeSorted(pans, findCvvs(text, pans));
}

function maskedPan(digits: string): string {
  const groups = Math.ceil((digits.length - 4) / 4);
  return `${`${MASK.repeat(4)} `.repeat(groups)}${digits.slice(-4)}`;
}

const count = (spans: readonly MaskSpan[], kind: MaskSpan['kind']) =>
  spans.filter((s) => s.kind === kind).length;

/**
 * Positions to replace in place, as flat [start, end) pairs in ascending order: every digit of
 * a span except the last four of a card. `offset` shifts them (attribute values in markup).
 */
function digitEdits(text: string, spans: readonly MaskSpan[], out: number[], offset = 0): void {
  for (const s of spans) {
    let n = 0;
    for (let k = s.start; k < s.end; k++) if (isDigit(text.charCodeAt(k))) n++;
    n -= s.kind === 'pan' ? 4 : 0;
    for (let k = s.start; k < s.end && n > 0; k++) {
      if (!isDigit(text.charCodeAt(k))) continue;
      out.push(offset + k, offset + k + 1);
      n--;
    }
  }
}

/** Replaces each [start, end) pair of `edits` (ascending, disjoint) by `mask`, in one pass. */
export function applyMaskEdits(text: string, edits: readonly number[], mask: string): string {
  if (edits.length === 0) return text;
  const parts: string[] = [];
  let at = 0;
  let e = 0;
  while (e < edits.length) {
    const s = edits[e] ?? 0;
    parts.push(text.slice(at, s));
    // Adjacent edits (the digits of one group) become one repeated mask.
    let run = 0;
    at = s;
    while (e < edits.length && edits[e] === at) {
      at = edits[e + 1] ?? at + 1;
      run++;
      e += 2;
    }
    parts.push(mask.repeat(run));
  }
  parts.push(text.slice(at));
  return parts.join('');
}

/** Masks card numbers (last four kept) and security codes in `text`. */
export function maskPaymentCards(text: string): CardMaskResult {
  const spans = findSpans(text);
  if (spans.length === 0) return { text, cards: 0, cvv: 0 };
  const parts: string[] = [];
  let at = 0;
  for (const s of spans) {
    parts.push(text.slice(at, s.start));
    parts.push(s.kind === 'pan' ? maskedPan(s.digits) : MASK.repeat(s.digits.length));
    at = s.end;
  }
  parts.push(text.slice(at));
  return { text: parts.join(''), cards: count(spans, 'pan'), cvv: count(spans, 'cvv') };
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
/** A tag: `<` then a name, `/`, `!` or `?`, up to the next `>` without crossing another `<`. */
const TAG = /<[A-Za-z/!?][^<>]*>/y;
const SPECIAL = /[<&]/g;
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/y;
/** Quoted attribute values inside one tag (no `<` or `>` in it: linear). */
const ATTRIBUTE = /=\s*(?:"([^"]*)"|'([^']*)')/g;

function entityAt(html: string, i: number): RegExpExecArray | null {
  ENTITY.lastIndex = i;
  return ENTITY.exec(html);
}

/**
 * Edits that mask card numbers and security codes in HTML: the visible text (entities decoded,
 * inline tags zero-width, block tags a line break) is searched, and each matched digit maps back
 * to its markup (a digit written as an entity is replaced whole). Quoted attribute values are
 * searched as plain text. One pass over the markup; flat [start, end) pairs, ascending.
 */
function htmlEdits(html: string): { edits: number[]; cards: number; cvv: number } {
  // Visible text, built from slices, with each character's start in the markup (-1: a break).
  const chunks: string[] = [];
  const from = new Int32Array(html.length + 1);
  let n = 0;
  const attrEdits: number[] = [];
  let cards = 0;
  let cvv = 0;
  let i = 0;
  let plain = 0; // start of the pending run of ordinary characters
  const flush = (end: number) => {
    if (end > plain) {
      chunks.push(html.slice(plain, end));
      for (let k = plain; k < end; k++) from[n++] = k;
    }
  };
  while (i < html.length) {
    const c = html.charCodeAt(i);
    if (c === 60 /* < */) {
      TAG.lastIndex = i;
      const tag = TAG.exec(html);
      if (tag) {
        flush(i);
        // Adjacent block tags (`</p><p>`) are one line break, as in the plain text.
        if (BLOCK_TAG.test(tag[0].slice(0, 12)) && n > 0 && from[n - 1] !== -1) {
          chunks.push('\n');
          from[n++] = -1;
        }
        if (tag[0].includes('=')) {
          for (const m of tag[0].matchAll(ATTRIBUTE)) {
            const value = m[1] ?? m[2] ?? '';
            const spans = findSpans(value);
            if (spans.length === 0) continue;
            const offset = i + m.index + m[0].length - 1 - value.length;
            digitEdits(value, spans, attrEdits, offset);
            cards += count(spans, 'pan');
            cvv += count(spans, 'cvv');
          }
        }
        i += tag[0].length;
        plain = i;
        continue;
      }
    } else if (c === 38 /* & */) {
      const m = entityAt(html, i);
      if (m) {
        flush(i);
        const code = m[1] ? Number(m[1]) : m[2] ? parseInt(m[2], 16) : undefined;
        const ch =
          code !== undefined && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : (NAMED_ENTITIES[(m[3] ?? '').toLowerCase()] ?? m[0]);
        // One visible character per entity (astral code points are never digits: '?' holds them).
        chunks.push(ch.length === 1 ? ch : '?');
        from[n++] = i;
        i += m[0].length;
        plain = i;
        continue;
      }
    }
    // Skip straight to the next character that may start a tag or an entity.
    SPECIAL.lastIndex = i + 1;
    i = SPECIAL.exec(html)?.index ?? html.length;
  }
  flush(html.length);
  const visible = chunks.join('');
  const spans = findSpans(visible);
  const textEdits: number[] = [];
  const positions: number[] = [];
  digitEdits(visible, spans, positions);
  for (let p = 0; p < positions.length; p += 2) {
    const a = from[positions[p] ?? 0] ?? -1;
    if (a < 0) continue;
    const len = html.charCodeAt(a) === 38 ? (entityAt(html, a)?.[0].length ?? 1) : 1;
    textEdits.push(a, a + len);
  }
  // Attribute edits lie inside tags, text edits outside: merge the two ascending lists.
  const edits: number[] = [];
  let x = 0;
  let y = 0;
  while (x < textEdits.length || y < attrEdits.length) {
    const tx = textEdits[x];
    const ay = attrEdits[y];
    if (tx !== undefined && (ay === undefined || tx < ay)) {
      edits.push(tx, textEdits[x + 1] ?? tx);
      x += 2;
    } else if (ay !== undefined) {
      edits.push(ay, attrEdits[y + 1] ?? ay);
      y += 2;
    }
  }
  return { edits, cards: cards + count(spans, 'pan'), cvv: cvv + count(spans, 'cvv') };
}

/**
 * Masks card numbers and security codes in sanitised HTML: each matched digit is replaced in the
 * markup itself by `mask` (keeping the last four digits of a card), so the markup stays intact.
 */
export function maskHtml(html: string, mask = MASK): CardMaskResult {
  if (!/[0-9\uFF10-\uFF19]|&#/.test(html)) return { text: html, cards: 0, cvv: 0 };
  const r = htmlEdits(html);
  return { text: applyMaskEdits(html, r.edits, mask), cards: r.cards, cvv: r.cvv };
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
  const parts: string[] = [];
  let at = 0;
  for (const s of findPans(text)) {
    parts.push(text.slice(at, s.start), replace(s.digits));
    at = s.end;
  }
  parts.push(text.slice(at));
  return parts.join('');
}

/**
 * In-place edits for raw text or HTML (the raw MIME masking maps them back to bytes): flat
 * [start, end) code-unit pairs, ascending, each to become one mask character.
 */
export function cardMaskEdits(
  text: string,
  html: boolean,
): { edits: number[]; cards: number; cvv: number } {
  if (html) {
    if (!/[0-9\uFF10-\uFF19]|&#/.test(text)) return { edits: [], cards: 0, cvv: 0 };
    return htmlEdits(text);
  }
  const spans = findSpans(text);
  const edits: number[] = [];
  digitEdits(text, spans, edits);
  return { edits, cards: count(spans, 'pan'), cvv: count(spans, 'cvv') };
}

/**
 * Length-preserving masking: every digit of a card number except the last four, and every digit
 * of a security code, becomes `mask` (one character), so offsets and line lengths stay valid.
 */
export function maskDigitsInPlace(text: string, mask = '*'): CardMaskResult {
  const r = cardMaskEdits(text, false);
  return { text: applyMaskEdits(text, r.edits, mask), cards: r.cards, cvv: r.cvv };
}

/** The security-code pattern, shared with the prompt redactor (ai/privacy/redact.ts). */
export const SECURITY_CODE_PATTERN = CVV;
export const SECURITY_CODE_BEFORE_PATTERN = CVV_BEFORE;
