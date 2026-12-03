/**
 * Payment card data at rest (functional audit, PCI DSS 3.3/3.4 spirit): customers paste full card
 * numbers and security codes into tickets, chats and mails. Model prompts were already redacted,
 * but the stored ticket kept the full number and the CVV in plain text, visible to every agent,
 * in exports, webhooks and backups. This masks them before anything is stored:
 *
 * - Primary account numbers: the text is cut into digit groups (ASCII or full-width digits) joined
 *   by a card-style separator: up to six blanks (spaces, tabs, no-break, figure, thin, ideographic
 *   spaces, and the invisible zero-width space, word joiner and soft hyphen), a dash (hyphen, en or
 *   em dash, minus) or dot with up to two blanks each side, or one line break with a few blanks
 *   around it. Every window of whole groups with 13-19 digits (each group 3+ digits) that passes
 *   the Luhn check AND has the issuer prefix and length of a real card scheme (Visa, Mastercard,
 *   Amex, Discover, JCB, Diners, UnionPay, RuPay, Maestro) is a candidate. Overlapping candidates
 *   are resolved together (re-review 2): the ones printed like a card (one run, 4-4-4-4, 4-6-5,
 *   4-6-4) win over other groupings (every card-like window stays: an Amex 4-4-4-3 or a 19-digit
 *   4-4-4-4-3 next to a printed card is not dropped), and the union is masked keeping the last four
 *   digits of the rightmost one, so a PIN code or a phone number in front of a card can never
 *   capture its first digits and leave the rest in clear. Digits around a card (an expiry, a CVV, a
 *   quantity) never stop it from being found.
 * - Not masked (an order number or a link matters to the agent): a number touching letters
 *   (`OD1234...`, ULIDs; letters that still say card, `card no4111...`, `cc4111...`, `...1111exp`,
 *   `...1111cvv`, do not count), in a link (its token has `://` or a leading `www.`), in a mail
 *   address (local-part characters join it to an `@`, or it ends the domain after one), after `+`
 *   (phone numbers); right after a label of numbers that are never cards (tracking, AWB, IMEI,
 *   serial, ISBN, EAN, UTR...) unless card words are near or it is printed in card groups; right
 *   after an identifier label (order, account, A/c, ref, customer, ticket, policy, booking...)
 *   under the same exceptions, and only when it is no strong-scheme card of the usual length (16
 *   digits, Amex 15): "my account 4111111111111111 was charged twice" is masked. Maestro and
 *   13-digit Visa numbers, and groupings no card uses, only with card words near (Maestro also when
 *   printed 4-4-4-4). Slashes, underscores and commas never join groups (dates, file names, lists),
 *   nor do digits of other scripts (Devanagari...).
 * - Card security codes after a label (CVV, CVC, CVV2, CID, CSC, CVN, "security code", "3 digit
 *   code"), also as "the CVV on the back is 123" or "123 is my CVV": masked to `•••`. The
 *   ambiguous labels CID and CSC need an explicit separator (":", "=", "is"), and a label inside a
 *   URL parameter or a mail content id (`?cid=1234`, `cid:1234@mail`) is not a code.
 * - HTML (`maskHtml`): entities are decoded, tags treated as zero-width (block tags as a line
 *   break) and whitespace runs collapsed as a browser does, so `4111&nbsp;1111...` and
 *   `<span>4111</span> <span>1111</span>...` are found; the digits of a match are replaced in
 *   place, so the markup stays intact. A `<` that does not start a tag (`total < 500`) is text.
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

const between = (n: number, lo: number, hi: number) => n >= lo && n <= hi;

/**
 * Card scheme by issuer prefix (the first four digits as a number) and length: 'strong', 'weak' (Maestro and
 * 13-digit Visa: their ranges and lengths also fit many account and reference numbers) or null.
 */
function cardScheme(p4: number, len: number): 'strong' | 'weak' | null {
  if (len < 13 || len > 19) return null;
  const p3 = Math.floor(p4 / 10);
  const p2 = Math.floor(p4 / 100);
  // Visa
  if (p4 >= 4000 && p4 <= 4999) {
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
  return (
    /^\d{13,19}$/.test(digits) && cardScheme(Number(digits.slice(0, 4)), digits.length) !== null
  );
}

/** ASCII and full-width digits (U+FF10-U+FF19). */
const isDigit = (c: number) => (c >= 48 && c <= 57) || (c >= 0xff10 && c <= 0xff19);
/**
 * Blank characters inside a printed card number: spaces, tabs, no-break, figure, thin, narrow
 * and ideographic spaces, and the invisible zero-width space, word joiner and soft hyphen.
 */
const BLANK = String.raw`[ \t\u00A0\u2007\u2009\u202F\u3000\u200B\u2060\u00AD\uFEFF]`;
/**
 * What may join two digit groups of one card number (bounded: at most a few characters): up to
 * six blanks, a dash (hyphen, en or em dash, minus) or dot with up to two blanks each side, or
 * one line break with a few blanks around it (re-review 3: pretty-printed and padded layouts).
 */
const GROUP_SEP = new RegExp(
  String.raw`^(?:${BLANK}{1,6}|${BLANK}{0,2}[-.\u2010-\u2015\u2212]${BLANK}{0,2}|${BLANK}{0,3}\r?\n${BLANK}{0,4})$`,
);
/** The longest separator GROUP_SEP accepts. */
const MAX_SEP = 8;
const LABEL_TAIL = String.raw`\s*(?:no\.?|number|num|id|code)?\s*[:#.-]?\s*$`;
/**
 * Labels of numbers that are never cards RIGHT before the number ("tracking no: 5105...", "UTR
 * 4519...", "IMEI 3569..."): such numbers are often 13-19 digits and Luhn-valid by chance.
 */
const NOT_A_CARD = new RegExp(
  String.raw`(?:^|[^\p{L}\p{N}])(?:tracking|track|awb|consignment|shipment|imei|serial|isbn|ean|upc|barcode|utr|rrn)${LABEL_TAIL}`,
  'iu',
);
/**
 * Identifier labels customers also put in front of a card ("my account 4111... was charged
 * twice", re-review 3): they keep a number in clear only when it is no strong-scheme card of the
 * scheme's usual length (16 digits, Amex 15), so an HDFC account (14 digits, Maestro range) or an
 * Amazon order id (3-7-7) stays readable.
 */
const ID_LABEL = new RegExp(
  String.raw`(?:^|[^\p{L}\p{N}])(?:order|account|acct|a\/c|ref|reference|txn|transaction|invoice|booking|pnr|policy|customer|ticket)${LABEL_TAIL}`,
  'iu',
);
/** Letters glued to a number that still say "card" ("card no4111...", "cc4111..."). */
const CARD_WORD_BEFORE = /(?:card|cc|visa|no|number)$/i;
/** Letters glued after a number that still say "card" ("...1111exp 12/27", "...1111cvv 123"). */
const CARD_WORD_AFTER = /^(?:exp|cvv|cvc)/i;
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
/** How far back a link marker ("://", a leading "www.") in the number's token counts. */
const TOKEN_CHARS = 200;
/** A mail address's local part is at most 64 characters, its domain at most 255 (RFC 5321). */
const LOCAL_CHARS = 64;
const DOMAIN_CHARS = 255;
const isAlnum = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
/** Characters of a mail address's local part (the common ones) and of a domain name. */
const isLocalChar = (c: number) =>
  isAlnum(c) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
const isDomainChar = (c: number) => isAlnum(c) || c === 46 || c === 45;

const CVV_SEP = String.raw`\s*(?:(?:is|was)\b\s*|[:=#-]\s*)`;
const CVV_FILLER = String.raw`(?:\s+(?:no\.?|number|code))?(?:\s+(?:on|at)\s+(?:the\s+)?(?:back|reverse|rear)(?:\s+of\s+(?:the\s+|my\s+)?card)?)?`;
const CVV_CLEAR = String.raw`cvv2?|cvc2?|cvn|card verification (?:code|value|number)|security code|(?:3|4|three|four)[- ]digit (?:security )?code`;
/**
 * Label then 3-4 digits. A label inside a URL or a mail content id is not a code (`?cid=`,
 * `/cvv/`, `cid:1234@`); CID and CSC need an explicit separator ("CSC 1234 Main Road" is a
 * service centre). Groups: 1 label + separator, 2 code.
 */
const CVV = new RegExp(
  String.raw`(?<![A-Za-z_?&=/.:@-])((?:(?:${CVV_CLEAR})${CVV_FILLER}(?:${CVV_SEP}|\s*)|(?:cid|csc)${CVV_FILLER}${CVV_SEP}))(\d{3,4})(?![\d@\w]|\.\w)`,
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
  /** The code's digits (card spans: empty, see `panDigits`). */
  digits: string;
}

/** A growable list of 32-bit integers (15 MB raw mails: no boxed arrays of millions). */
class IntList {
  /** The values (read once building is done: it is replaced as the list grows). */
  data = new Int32Array(16);
  length = 0;
  push(v: number): void {
    if (this.length === this.data.length) {
      const next = new Int32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
  view(): Int32Array {
    return this.data.subarray(0, this.length);
  }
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
  const n = lens.length;
  if (n === 1) return 2;
  const last = lens[n - 1] ?? 0;
  if (n === 3 && lens[0] === 4 && lens[1] === 6 && (last === 5 || last === 4)) return 2;
  for (let k = 0; k < n - 1; k++) if (lens[k] !== 4) return 0;
  if (n === 4 && last === 4) return 2;
  return last === 3 || last === 4 ? 1 : 0;
}

const p2Of = (p4: number) => Math.floor(p4 / 100);
/** Luhn doubling of one digit. */
const DOUBLED = [0, 2, 4, 6, 8, 1, 3, 5, 7, 9];

/** Whitespace that ends a link or a mail address. */
const isSpace = (c: number) => c <= 32 || c === 0xa0 || c === 0x2028 || c === 0x3000;

/** Card numbers in `text` (indices into `text`), sorted and non-overlapping. */
function findPans(text: string): MaskSpan[] {
  // Digit groups as parallel arrays (no per-group objects or strings: 15 MB raw mails), with
  // whether each sits in a link or a mail address, found in the same linear pass (re-review 3:
  // no per-candidate rescans of the surrounding token).
  const starts = new IntList();
  const ends = new IntList();
  /** 1: the group's token has a link marker before it, or it ends a mail address's domain. */
  const linkOrDomain = new IntList();
  let tokenStart = 0;
  let linkAt = -TOKEN_CHARS - 1;
  let domainStart = 0;
  for (let k = 0; k < text.length;) {
    const c = text.charCodeAt(k);
    if (isDigit(c)) {
      const at = text.charCodeAt(domainStart - 1);
      const inDomain =
        at === 64 /* @ */ &&
        k - domainStart <= DOMAIN_CHARS &&
        isLocalChar(text.charCodeAt(domainStart - 2));
      starts.push(k);
      linkOrDomain.push(k - linkAt <= TOKEN_CHARS || inDomain ? 1 : 0);
      while (k < text.length && isDigit(text.charCodeAt(k))) k++;
      ends.push(k);
      continue;
    }
    if (isSpace(c)) {
      tokenStart = k + 1;
      linkAt = -TOKEN_CHARS - 1;
    } else if (c === 58 /* : */ && text.startsWith('//', k + 1)) {
      linkAt = k;
    } else if (
      k === tokenStart &&
      (c | 32) === 119 /* w */ &&
      /^www\./i.test(text.slice(k, k + 4))
    ) {
      linkAt = k;
    }
    if (!isDomainChar(c)) domainStart = k + 1;
    k++;
  }
  const gStart = starts.data;
  const gEnd = ends.data;
  const gLinkOrDomain = linkOrDomain.data;
  const groupCount = starts.length;
  // gLocal[g]: the digits up to group g's end are the local part of a mail address (a run of
  // local-part characters from there reaches an "@" and a domain). One monotone pointer.
  const gLocal = new Uint8Array(groupCount);
  for (let g = 0, p = 0; g < groupCount; g++) {
    const e = gEnd[g] ?? 0;
    p = Math.max(p, e);
    while (p < text.length && isLocalChar(text.charCodeAt(p))) p++;
    gLocal[g] =
      text.charCodeAt(p) === 64 && p - e <= LOCAL_CHARS && isAlnum(text.charCodeAt(p + 1)) ? 1 : 0;
  }
  const len = (g: number) => (gEnd[g] ?? 0) - (gStart[g] ?? 0);
  const digitAt = (k: number) => {
    const c = text.charCodeAt(k);
    return c >= 0xff10 ? c - 0xff10 : c - 48;
  };
  // gJoin[g]: group g continues group g - 1 (a card separator between them), computed once.
  const gJoin = new Uint8Array(groupCount + 1);
  for (let g = 1; g < groupCount; g++) {
    const a = gEnd[g - 1] ?? 0;
    const b = gStart[g] ?? 0;
    if (b - a > MAX_SEP) continue;
    const c = text.charCodeAt(a);
    gJoin[g] = (b - a === 1 && (c === 32 || c === 45)) || GROUP_SEP.test(text.slice(a, b)) ? 1 : 0;
  }
  const joins = (g: number) => gJoin[g] === 1;
  // Luhn sums of each group for both parities (digits at even or odd offsets doubled), so a
  // window's check adds two numbers per group (groups longer than a card are never summed).
  const gEvenDoubled = new Int32Array(groupCount);
  const gOddDoubled = new Int32Array(groupCount);
  for (let g = 0; g < groupCount; g++) {
    const a = gStart[g] ?? 0;
    const b = gEnd[g] ?? 0;
    if (b - a > 19) continue;
    let even = 0;
    let odd = 0;
    for (let k = a; k < b; k++) {
      const d = digitAt(k);
      const dd = DOUBLED[d] ?? 0;
      even += (k - a) % 2 === 0 ? dd : d;
      odd += (k - a) % 2 === 0 ? d : dd;
    }
    gEvenDoubled[g] = even;
    gOddDoubled[g] = odd;
  }
  const near = (i: number, j: number) => {
    const s = gStart[i] ?? 0;
    const e = gEnd[j] ?? 0;
    return `${text.slice(Math.max(0, s - CONTEXT_CHARS), s)} ${text.slice(e, e + CONTEXT_CHARS)}`;
  };

  // Candidate windows (groups wI..wJ inclusive, wS how card-like), ascending by wI then wJ.
  const winI = new IntList();
  const winJ = new IntList();
  const winS = new IntList();
  const lens: number[] = [];
  for (let i = 0; i < groupCount; i++) {
    const start = gStart[i] ?? 0;
    if (len(i) < 3) continue;
    const before = text[start - 1] ?? '';
    // Part of a word or an identifier, or an international phone number; letters that still
    // say "card" ("card no4111...", "cc4111...") do not count (re-review 3).
    const glued =
      isWordChar(before) && !CARD_WORD_BEFORE.test(text.slice(Math.max(0, start - 6), start));
    if (before === '+' || glued || gLinkOrDomain[i] === 1) continue;
    // The issuer prefix needs the first four digits (the first group may have three).
    let head = 0;
    let headDigits = 0;
    for (let g = i; g < groupCount && headDigits < 4 && (g === i || joins(g)); g++) {
      for (let k = gStart[g] ?? 0; k < (gEnd[g] ?? 0) && headDigits < 4; k++, headDigits++) {
        head = head * 10 + digitAt(k);
      }
    }
    let total = 0;
    // Luhn sums kept for both parities as groups are added (no digit strings per window):
    // `evenDoubled` doubles the digits at even offsets from the window start, `oddDoubled` the rest.
    let evenDoubled = 0;
    let oddDoubled = 0;
    lens.length = 0;
    const accepted = winI.length;
    // A printed window refused only for letters glued after it ("...1353 419thanks").
    let gluedJ = -1;
    let gluedScore = 0;
    for (let j = i; j < groupCount; j++) {
      const lj = len(j);
      if (lj < 3 || (j > i && !joins(j)) || total + lj > 19) break;
      const ge = gEvenDoubled[j] ?? 0;
      const go = gOddDoubled[j] ?? 0;
      evenDoubled += total % 2 === 0 ? ge : go;
      oddDoubled += total % 2 === 0 ? go : ge;
      total += lj;
      lens.push(lj);
      if (total < 13 || headDigits < 4) continue;
      const scheme = cardScheme(head, total);
      if (!scheme) continue;
      const end = gEnd[j] ?? 0;
      // The last digit is never doubled: digits at the other parity are.
      if ((total % 2 === 1 ? oddDoubled : evenDoubled) % 10 !== 0) continue;
      const gluedAfter =
        isWordChar(text[end] ?? '') && !CARD_WORD_AFTER.test(text.slice(end, end + 3));
      if (gLocal[j] === 1) continue;
      const score = shapeScore(lens);
      let words: boolean | undefined;
      const cardWords = () => (words ??= CARD_WORDS.test(near(i, j)));
      // Printed in card groups (4-4-4-4, 4-6-5, 4-6-4, and fours with a short last group).
      const printed = score >= 1 && lens.length > 1;
      // Groupings no card uses, Maestro and 13-digit Visa: only with card words near.
      const fours = lens.length === 4 && score === 2;
      if ((score === 0 || (scheme === 'weak' && !fours)) && !cardWords()) {
        continue;
      }
      if (!printed) {
        const label = text.slice(Math.max(0, start - CONTEXT_CHARS), start);
        // A strong-scheme number of the scheme's usual length is a card even after an id label.
        const usual =
          scheme === 'strong' &&
          (total === 16 || (total === 15 && (p2Of(head) === 34 || p2Of(head) === 37)));
        if ((NOT_A_CARD.test(label) || (!usual && ID_LABEL.test(label))) && !cardWords()) continue;
      }
      if (gluedAfter) {
        if (printed) {
          gluedJ = j;
          gluedScore = score;
        }
        continue;
      }
      winI.push(i);
      winJ.push(j);
      winS.push(score);
    }
    // Round 4: when a shorter window from this group is a card, the glued longer one is masked
    // with it, so a 19-digit 4-4-4-4-3 shows only its last four, not "1353 419".
    if (gluedJ >= 0 && winI.length > accepted && gluedJ > (winJ.data[winJ.length - 1] ?? 0)) {
      winI.push(i);
      winJ.push(gluedJ);
      winS.push(gluedScore);
    }
  }

  // Overlapping candidates are one decision: the most card-like win, their union is masked.
  // Every card-like window stays (re-review 3): a shorter-scored real card (Amex 4-4-4-3, a
  // 19-digit 4-4-4-4-3) next to a printed one is masked too, not dropped from the union.
  const wI = winI.data;
  const wJ = winJ.data;
  const wS = winS.data;
  const windowCount = winI.length;
  const spans: MaskSpan[] = [];
  const emit = (first: number, last: number) => {
    spans.push({
      start: gStart[first] ?? 0,
      end: gEnd[last] ?? 0,
      kind: 'pan',
      digits: '', // read from the text when needed (panDigits): a 15 MB span is never copied
    });
  };
  let c = 0;
  while (c < windowCount) {
    let end = wJ[c] ?? 0;
    let best = wS[c] ?? 0;
    let next = c + 1;
    for (; next < windowCount && (wI[next] ?? 0) <= end; next++) {
      end = Math.max(end, wJ[next] ?? 0);
      best = Math.max(best, wS[next] ?? 0);
    }
    // The picked windows of the component, unions of the overlapping ones.
    let first = -1;
    let last = -1;
    for (let k = c; k < next; k++) {
      const score = wS[k] ?? 0;
      if (score !== best && score < 1) continue;
      const wi = wI[k] ?? 0;
      if (first >= 0 && wi <= last) {
        last = Math.max(last, wJ[k] ?? 0);
        continue;
      }
      if (first >= 0) emit(first, last);
      first = wi;
      last = wJ[k] ?? 0;
    }
    if (first >= 0) emit(first, last);
    c = next;
  }
  return spans;
}

/** Security codes in `text`, outside the given (sorted) card spans. */
/** Every security-code label contains one of these (a cheap test before the full patterns). */
const CVV_HINT = /cv[vcn]|cid|csc|security code|card verification|digit (?:security )?code/i;

function findCvvs(text: string, pans: readonly MaskSpan[]): MaskSpan[] {
  if (!CVV_HINT.test(text)) return [];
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

/** The digits of a card span (ASCII), read from the text. */
const panDigits = (text: string, s: MaskSpan) =>
  asciiDigits(text.slice(s.start, s.end).replace(/[^0-9\uFF10-\uFF19]/g, ''));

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
function digitEdits(text: string, spans: readonly MaskSpan[], out: IntList, offset = 0): void {
  for (const s of spans) {
    let n = 0;
    for (let k = s.start; k < s.end; k++) if (isDigit(text.charCodeAt(k))) n++;
    n -= s.kind === 'pan' ? 4 : 0;
    for (let k = s.start; k < s.end && n > 0; k++) {
      if (!isDigit(text.charCodeAt(k))) continue;
      out.push(offset + k);
      out.push(offset + k + 1);
      n--;
    }
  }
}

/** Replaces each [start, end) pair of `edits` (ascending, disjoint) by `mask`, in one pass. */
export function applyMaskEdits(text: string, edits: ArrayLike<number>, mask: string): string {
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
    parts.push(s.kind === 'pan' ? maskedPan(panDigits(text, s)) : MASK.repeat(s.digits.length));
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
  mdash: '\u2014',
  minus: '\u2212',
  hyphen: '-',
  numsp: '\u2007',
  shy: '\u00AD',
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

/** Runs of collapsible HTML whitespace (and block breaks, written as line breaks). */
const HTML_SPACE_RUN = /[ \t\r\n\f]{2,}/g;

/**
 * Collapses whitespace runs in the visible text as a browser does (re-review 3): `</td>\n  <td>`
 * and pretty-printed `<span>` lists are one separator, a line break when the run has one.
 * `from` is compacted to match (whitespace never maps back to an edit).
 */
function collapseWhitespace(visible: string, from: Int32Array): string {
  const out: string[] = [];
  let w = 0;
  let seg = 0;
  for (const m of visible.matchAll(HTML_SPACE_RUN)) {
    out.push(visible.slice(seg, m.index), m[0].includes('\n') ? '\n' : ' ');
    from.copyWithin(w, seg, m.index);
    w += m.index - seg;
    from[w++] = -1;
    seg = m.index + m[0].length;
  }
  if (seg === 0) return visible;
  out.push(visible.slice(seg));
  from.copyWithin(w, seg, visible.length);
  return out.join('');
}

/**
 * Edits that mask card numbers and security codes in HTML: the visible text (entities decoded,
 * inline tags zero-width, block tags a line break) is searched, and each matched digit maps back
 * to its markup (a digit written as an entity is replaced whole). Quoted attribute values are
 * searched as plain text. One pass over the markup; flat [start, end) pairs, ascending.
 */
function htmlEdits(html: string): { edits: Int32Array; cards: number; cvv: number } {
  // Visible text, built from slices, with each character's start in the markup (-1: a break).
  const chunks: string[] = [];
  const from = new Int32Array(html.length + 1);
  let n = 0;
  const attrList = new IntList();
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
            digitEdits(value, spans, attrList, offset);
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
  const visible = collapseWhitespace(chunks.join(''), from);
  const spans = findSpans(visible);
  const textList = new IntList();
  const positionList = new IntList();
  digitEdits(visible, spans, positionList);
  const positions = positionList.view();
  for (let p = 0; p < positions.length; p += 2) {
    const a = from[positions[p] ?? 0] ?? -1;
    if (a < 0) continue;
    const len = html.charCodeAt(a) === 38 ? (entityAt(html, a)?.[0].length ?? 1) : 1;
    textList.push(a);
    textList.push(a + len);
  }
  const textEdits = textList.view();
  const attrEdits = attrList.view();
  // Attribute edits lie inside tags, text edits outside: merge the two ascending lists.
  const edits = new IntList();
  let x = 0;
  let y = 0;
  while (x < textEdits.length || y < attrEdits.length) {
    const tx = textEdits[x];
    const ay = attrEdits[y];
    if (tx !== undefined && (ay === undefined || tx < ay)) {
      edits.push(tx);
      edits.push(textEdits[x + 1] ?? tx);
      x += 2;
    } else if (ay !== undefined) {
      edits.push(ay);
      edits.push(attrEdits[y + 1] ?? ay);
      y += 2;
    }
  }
  return {
    edits: edits.view(),
    cards: cards + count(spans, 'pan'),
    cvv: cvv + count(spans, 'cvv'),
  };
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
    parts.push(text.slice(at, s.start), replace(panDigits(text, s)));
    at = s.end;
  }
  parts.push(text.slice(at));
  return parts.join('');
}

const NO_EDITS = new Int32Array(0);

/**
 * In-place edits for raw text or HTML (the raw MIME masking maps them back to bytes): flat
 * [start, end) code-unit pairs, ascending, each to become one mask character.
 */
export function cardMaskEdits(
  text: string,
  html: boolean,
): { edits: Int32Array; cards: number; cvv: number } {
  if (html) {
    if (!/[0-9\uFF10-\uFF19]|&#/.test(text)) return { edits: NO_EDITS, cards: 0, cvv: 0 };
    return htmlEdits(text);
  }
  const spans = findSpans(text);
  if (spans.length === 0) return { edits: NO_EDITS, cards: 0, cvv: 0 };
  const edits = new IntList();
  digitEdits(text, spans, edits);
  return { edits: edits.view(), cards: count(spans, 'pan'), cvv: count(spans, 'cvv') };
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
