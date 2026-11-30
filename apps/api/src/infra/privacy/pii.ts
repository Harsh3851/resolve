/**
 * PII minimisation (ADR-0010) applied to customer text before it reaches any external model:
 * quoted reply history and signatures are stripped, then emails, card-like numbers
 * (Luhn-checked), IBANs (mod-97 checked), phone numbers and postal codes are replaced with
 * typed placeholders (`[EMAIL_1]`, `[PHONE_1]`, ...). The same value always maps to the same
 * placeholder, and `entities` lets a caller (Phase 5 drafts) re-insert the real values.
 * Retrieval (Phase 4) embeds only the masked text and discards the map.
 */
export type PiiType = 'EMAIL' | 'CARD' | 'IBAN' | 'PHONE' | 'POSTCODE';

export interface PiiEntity {
  type: PiiType;
  placeholder: string;
  value: string;
}

export interface MinimisedText {
  text: string;
  entities: PiiEntity[];
}

const QUOTE_HEADER = /^(?:On\s.{1,200}\swrote:|-{2,}\s*Original Message\s*-{2,}|From:\s.+)$/im;
const SIGNATURE_DELIMITER = /^-- ?$/m;
const MOBILE_FOOTER = /^Sent from my [\w\s]{2,40}$/im;

/** Removes quoted history (`>` lines, "On ... wrote:" and everything below) and signatures. */
export function stripQuotesAndSignature(input: string): string {
  let text = input.replace(/\r\n?/g, '\n');
  const header = QUOTE_HEADER.exec(text);
  if (header) text = text.slice(0, header.index);
  const sig = SIGNATURE_DELIMITER.exec(text);
  if (sig) text = text.slice(0, sig.index);
  const mobile = MOBILE_FOOTER.exec(text);
  if (mobile) text = text.slice(0, mobile.index);
  return text
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
    .trim();
}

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
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const chunk = code >= 65 ? String(code - 55) : ch;
    for (const c of chunk) rem = (rem * 10 + (c.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

// Bounded quantifiers (RFC limits: local part 64, labels 63) keep every pattern linear in the
// input length (review H4: the unbounded form was quadratic on long letter runs).
const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8}/gu;
const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g;
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
const PHONE = /(?<![\w[])\+?\d[\d ().-]{6,18}\d(?![\w\]])/g;
// UK postcodes, US ZIP+4, and 5-6 digit codes only when labelled (bare numbers are usually order ids).
const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/g;
const US_ZIP4 = /\b\d{5}-\d{4}\b/g;
const LABELLED_CODE = /\b(zip|post(?:al)?\s?code|pin\s?code|pin)(\s*[:#-]?\s*)(\d{5,6})\b/gi;

/** Default input bound: callers slice to their own budget first (retrieval uses 4 800 chars). */
export const PII_MAX_INPUT_CHARS = 100_000;

/**
 * Strips quotes/signatures and masks PII with typed, numbered placeholders. Input beyond
 * `maxChars` is dropped before any pattern runs (every pattern is linear, the bound keeps the
 * constant small).
 */
export function minimisePii(input: string, maxChars = PII_MAX_INPUT_CHARS): MinimisedText {
  const entities: PiiEntity[] = [];
  const byValue = new Map<string, string>();
  const counters: Record<PiiType, number> = { EMAIL: 0, CARD: 0, IBAN: 0, PHONE: 0, POSTCODE: 0 };
  const placeholder = (type: PiiType, value: string): string => {
    const key = `${type}:${value}`;
    const existing = byValue.get(key);
    if (existing) return existing;
    const p = `[${type}_${String(++counters[type])}]`;
    byValue.set(key, p);
    entities.push({ type, placeholder: p, value });
    return p;
  };

  let text = stripQuotesAndSignature(input.slice(0, maxChars));
  text = text.replace(EMAIL, (m) => placeholder('EMAIL', m));
  text = text.replace(IBAN, (m) => (ibanValid(m) ? placeholder('IBAN', m) : m));
  text = text.replace(CARD, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? placeholder('CARD', m) : m;
  });
  text = text.replace(UK_POSTCODE, (m) => placeholder('POSTCODE', m));
  text = text.replace(US_ZIP4, (m) => placeholder('POSTCODE', m));
  text = text.replace(
    LABELLED_CODE,
    (_m, label: string, sep: string, code: string) =>
      `${label}${sep}${placeholder('POSTCODE', code)}`,
  );
  text = text.replace(PHONE, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15 ? placeholder('PHONE', m) : m;
  });
  return { text, entities };
}
