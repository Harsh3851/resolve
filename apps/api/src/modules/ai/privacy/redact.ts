import {
  replaceCardNumbers,
  SECURITY_CODE_BEFORE_PATTERN,
  SECURITY_CODE_PATTERN,
} from '../../../infra/privacy/card-mask.js';
import { minimisePii, type PiiEntity } from '../../../infra/privacy/pii.js';

/*
 * PII redaction for AI prompts (ADR-0010). Builds on the shared minimiser (quoted history and
 * signatures stripped; emails, Luhn-checked cards, IBANs, phones, postcodes masked) and adds:
 *
 * - street addresses (`12 Baker Street`, `221B Main Rd, Apt 4`) as [ADDRESS_n];
 * - the identifiers the server already knows about the conversation (the customer's name and
 *   email) wherever they appear, so a signature-less "Thanks, Priya Sharma" is masked too.
 *
 * One map per prompt: the same value always gets the same placeholder across every text of the
 * prompt (subject, thread, summaries). `restore` puts real values back into model output shown to
 * agents. Card numbers and IBANs are never re-inserted in full: a draft could otherwise echo
 * payment data back to a mailbox; they come back as their last four characters.
 */

export type RedactionType = PiiEntity['type'] | 'ADDRESS' | 'NAME' | 'ID' | 'UPI' | 'SECRET';

export interface RedactionEntity {
  type: RedactionType;
  placeholder: string;
  value: string;
}

const STREET_SUFFIX =
  '(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd|way|court|ct|place|pl|square|sq|terrace|close|crescent|highway|hwy|marg|nagar)';
const ADDRESS = new RegExp(
  `\\b\\d{1,5}[A-Za-z]?(?:[ ,]{1,2}[A-Z][\\p{L}'-]{1,30}){1,4}[ ]${STREET_SUFFIX}\\b\\.?(?:,?\\s(?:apt|apartment|unit|suite|flat|floor)\\.?\\s?[\\w-]{1,8})?`,
  'giu',
);

const PLACEHOLDER = /\[(EMAIL|CARD|IBAN|PHONE|POSTCODE|ADDRESS|NAME|ID|UPI|SECRET)_(\d{1,4})\]/g;
/** Links where placeholders are never restored: URLs, mailto:, and bare domains with a path. */
const URL_SPAN =
  /\b(?:https?:\/\/|www\.|mailto:)[^\s<>()]+|\b(?:[a-z0-9-]{1,63}\.)+[a-z]{2,24}\/[^\s<>()]*/gi;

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

function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  let rem = 0;
  for (const ch of iban.slice(4) + iban.slice(0, 4)) {
    const code = ch.charCodeAt(0);
    for (const c of code >= 65 ? String(code - 55) : ch)
      rem = (rem * 10 + (c.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/**
 * Formats the shared minimiser does not cover (review M5), applied first: secrets, UPI ids,
 * national ids (PAN, Aadhaar, SSN, passport), card numbers with dots, lower-case or unspaced
 * IBANs, and Indian PIN codes after a place name. Patterns are bounded (linear).
 */
const EXTRA: readonly [RedactionType, RegExp, (m: string) => boolean][] = [
  // A card already masked at rest (infra/privacy/card-mask.ts) keeps its last four digits: it
  // still goes out as a placeholder, so the provider never sees even the tail. Grouped
  // (`•••• •••• •••• 1111`) or masked in place in HTML (`••••••••••••1111`, `••••&nbsp;...`
  // read as text): at least eight mask characters.
  // Separators as the masking accepts them (re-review 3): up to six blanks, dots or dashes, or a
  // line break with a little indentation.
  [
    'CARD',
    new RegExp(
      String.raw`(?<![•\d])•(?:(?:[ \t\u00A0\u2007\u2009\u202F\u3000.\u2010-\u2015\u2212-]{0,6}|[ \t]{0,4}\r?\n[ \t]{0,4})•){7,17}(?:[ \t\u00A0\u2007\u2009\u202F\u3000.\u2010-\u2015\u2212-]{0,6}|[ \t]{0,4}\r?\n[ \t]{0,4})\d{4}(?!\d)`,
      'g',
    ),
    () => true,
  ],
  [
    'SECRET',
    /\b(?:password|passcode|pwd|otp|one[- ]time code|pin)\s*(?:is|:|=)\s*\S{3,64}/gi,
    () => true,
  ],
  // Card security codes after their label, or before "is my CVV" (shared with the at-rest
  // masking, infra/privacy/card-mask.ts): never sent.
  ['SECRET', SECURITY_CODE_PATTERN, () => true],
  ['SECRET', SECURITY_CODE_BEFORE_PATTERN, () => true],
  [
    'SECRET',
    /\b(?:sk|pk|rk)[-_](?:live|test)[-_][A-Za-z0-9]{8,64}\b|\bgh[pousr]_[A-Za-z0-9]{20,64}\b|\bAKIA[A-Z0-9]{16}\b/g,
    () => true,
  ],
  [
    'UPI',
    /\b[\w.-]{2,64}@(?:ok[a-z]{2,10}|ybl|upi|paytm|ibl|axl|apl|icici|sbi|hdfcbank|axisbank|freecharge|kotak)\b(?!\.[a-z])/gi,
    () => true,
  ],
  ['ID', /\b[A-PR-WYa-pr-wy][1-9]\d{6}\b/g, () => true],
  [
    'CARD',
    /\b\d{4}(?:[ .-]\d{4}){3}\b|\b\d{4}[ .-]\d{6}[ .-]\d{5}\b/g,
    (m) => luhn(m.replace(/\D/g, '')),
  ],
  [
    'IBAN',
    /\b[a-zA-Z]{2}\d{2}(?:[ ]?[a-zA-Z0-9]{4}){2,7}(?:[ ]?[a-zA-Z0-9]{1,4})?\b/g,
    (m) => ibanValid(m),
  ],
  // GSTIN (embeds the PAN) before the PAN itself.
  ['ID', /\b\d{2}[A-Za-z]{5}\d{4}[A-Za-z][1-9A-Za-z][Zz][0-9A-Za-z]\b/g, () => true],
  // PAN in either case: the 4th letter is the holder type (P, C, H, F, A, T, B, L, J, G).
  [
    'ID',
    /\b[A-Z]{3}[PCHFATBLJG][A-Z]\d{4}[A-Z]\b|\b[a-z]{3}[pchfatbljg][a-z]\d{4}[a-z]\b/g,
    () => true,
  ],
  ['ID', /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g, (m) => m.replace(/\D/g, '').length === 12],
  ['POSTCODE', /(?<=\b\p{Lu}\p{Ll}{2,30}[ ,]{1,2})[1-9]\d{2} ?\d{3}\b/gu, () => true],
  // Indian PIN after "PIN"/"pincode"/"postal code", after a place name and a dash or comma
  // ("Bangalore - 560001", "mumbai, 400001"), or after a major city in any case ("560 001").
  [
    'POSTCODE',
    /(?<=\b(?:pin|pin ?code|postal code|zip(?: code)?)\s?[:#-]?\s?)[1-9]\d{2} ?\d{3}\b|(?<=\b\p{L}{3,30} ?[-–,] ?)[1-9]\d{2} ?\d{3}\b(?![\d-])|(?<=\b(?:bengaluru|bangalore|mumbai|delhi|chennai|kolkata|hyderabad|pune|ahmedabad|jaipur|lucknow|noida|gurgaon|gurugram|kochi|indore|bhopal|chandigarh|nagpur|surat) )[1-9]\d{2} ?\d{3}\b/giu,
    () => true,
  ],
  ['ID', /\b\d{3}-\d{2}-\d{4}\b/g, () => true],
];

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A redaction session shared by all texts of one prompt. */
export class Redactor {
  private readonly entities: RedactionEntity[] = [];
  private readonly byValue = new Map<string, string>();
  private readonly counters = new Map<RedactionType, number>();

  constructor(
    private readonly enabled: boolean,
    /** Known identifiers of the conversation (customer name and email). */
    private readonly known: { name?: string | null; email?: string | null } = {},
  ) {}

  private placeholder(type: RedactionType, value: string): string {
    const key = `${type}:${value.toLowerCase()}`;
    const existing = this.byValue.get(key);
    if (existing) return existing;
    const n = (this.counters.get(type) ?? 0) + 1;
    this.counters.set(type, n);
    const p = `[${type}_${String(n)}]`;
    this.byValue.set(key, p);
    this.entities.push({ type, placeholder: p, value });
    return p;
  }

  /**
   * Strips quoted history/signatures and (when enabled) masks personal data. With redaction off
   * (a workspace choice, audited) the text is still trimmed of quotes and signatures.
   */
  redact(input: string, maxChars: number): string {
    if (!this.enabled) return minimiseQuotesOnly(input, maxChars);
    // Placeholders typed by the customer must not alias real ones on restore.
    let cleaned = input
      .slice(0, maxChars)
      .replace(PLACEHOLDER, (_m, t: string, n: string) => `(${t} ${n})`);
    // Card numbers in any layout the at-rest masking knows (next to an expiry or a CVV, no-break
    // spaces, full-width digits): texts stored before that masking still never reach a provider.
    cleaned = replaceCardNumbers(cleaned, (digits) => this.placeholder('CARD', digits));
    for (const [type, re, accept] of EXTRA) {
      cleaned = cleaned.replace(re, (m) => (accept(m) ? this.placeholder(type, m) : m));
    }
    const minimised = minimisePii(cleaned, maxChars);
    // Re-key the minimiser's placeholders into this prompt-wide map in one pass.
    const local = new Map(minimised.entities.map((e) => [e.placeholder, e]));
    let text = minimised.text.replace(PLACEHOLDER, (m) => {
      const e = local.get(m);
      return e ? this.placeholder(e.type, e.value) : m;
    });
    text = text.replace(ADDRESS, (m) => this.placeholder('ADDRESS', m));
    const email = this.known.email?.trim();
    if (email) {
      text = text.replace(new RegExp(escapeRegExp(email), 'gi'), (m) =>
        this.placeholder('EMAIL', m),
      );
    }
    const name = this.known.name?.trim();
    if (name && name.length >= 3) {
      const parts = [name, ...name.split(/\s+/).filter((p) => p.length >= 3)];
      for (const part of parts) {
        text = text.replace(
          new RegExp(`(?<![\\p{L}\\[])${escapeRegExp(part)}(?![\\p{L}\\]])`, 'giu'),
          (m) => this.placeholder('NAME', m),
        );
      }
    }
    return text;
  }

  get applied(): boolean {
    return this.enabled;
  }

  /** Placeholder counts per type (logged in the AI call log; never the values). */
  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const e of this.entities) out[e.type] = (out[e.type] ?? 0) + 1;
    return out;
  }

  /**
   * Re-inserts real values for this prompt's placeholders. Never inside a URL (a link could carry
   * customer data to a third party, review M4: placeholders there are dropped). Cards, IBANs and
   * national ids come back only as their last four characters; secrets never come back.
   */
  restore(output: string): string {
    const byPlaceholder = new Map(this.entities.map((e) => [e.placeholder, e]));
    const outsideUrls = output.replace(URL_SPAN, (url) => url.replace(PLACEHOLDER, ''));
    const restored = outsideUrls.replace(PLACEHOLDER, (m, type: string) => {
      const e = byPlaceholder.get(m);
      // A name placeholder the prompt never issued (the model invented a greeting) is dropped.
      if (!e) return type === 'NAME' ? '\uE000' : m;
      const tail = e.value.replace(/[\s.-]/g, '').slice(-4);
      if (e.type === 'CARD') return `[card ending ${tail}]`;
      if (e.type === 'IBAN') return `[account ending ${tail}]`;
      if (e.type === 'ID') return `[id ending ${tail}]`;
      if (e.type === 'SECRET') return '[removed]';
      return e.value;
    });
    return restored.replace(/ ?\uE000/g, '').replace(/ +([,.!?])/g, '$1');
  }

  /** The value behind one exact placeholder (typed tool arguments only), else undefined. */
  valueFor(token: string): string | undefined {
    const e = this.entities.find((x) => x.placeholder === token.trim());
    return e && (e.type === 'PHONE' || e.type === 'POSTCODE') ? e.value : undefined;
  }

  /** Every masked value (tests assert none of them reaches a provider payload). */
  values(): string[] {
    return this.entities.map((e) => e.value);
  }
}

function minimiseQuotesOnly(input: string, maxChars: number): string {
  // minimisePii strips quotes first; run it and undo the masking by restoring every entity.
  const { text, entities } = minimisePii(input, maxChars);
  let out = text;
  for (const e of entities) out = out.split(e.placeholder).join(e.value);
  return out;
}
