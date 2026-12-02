import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/*
 * The eval datasets must be synthetic (PLAN Phase 8 negative test: "dataset contains no real
 * PII"). This lint flags values that look like real personal data:
 * - email addresses outside the reserved example domains (RFC 2606/6761: example.com/.net/.org,
 *   *.example, *.test, *.invalid, *.localhost);
 * - card numbers that pass the Luhn check, except the published test numbers;
 * - IBANs that pass the mod-97 check, except the published example IBANs.
 * Phone numbers and street addresses are not checked: synthetic ones cannot be told apart from
 * real ones by syntax, which is why datasets are written by hand from fictional templates.
 */

export interface PiiFinding {
  kind: 'email' | 'card' | 'iban';
  value: string;
}

const RESERVED_EMAIL_DOMAIN =
  /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;

/** Published test card numbers (Stripe, Visa, Mastercard, Amex documentation). */
const TEST_CARDS = new Set([
  '4242424242424242',
  '4111111111111111',
  '4000056655665556',
  '5555555555554444',
  '5105105105105100',
  '378282246310005',
  '371449635398431',
  '6011111111111117',
]);

/** Example IBANs from the IBAN registry and bank documentation. */
const EXAMPLE_IBANS = new Set([
  'GB82WEST12345698765432',
  'DE89370400440532013000',
  'FR1420041010050500013M02606',
  'NL91ABNA0417164300',
  'GB29NWBK60161331926819',
]);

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

function ibanValid(iban: string): boolean {
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of v) rem = (rem * 10 + Number(digit)) % 97;
  }
  return rem === 1;
}

export function findPii(text: string): PiiFinding[] {
  const out: PiiFinding[] = [];
  for (const m of text.matchAll(
    /[A-Za-z0-9._%+-]{1,64}@((?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24})\b/g,
  )) {
    const domain = (m[1] ?? '').replace(/\.$/, '');
    if (!RESERVED_EMAIL_DOMAIN.test(domain)) out.push({ kind: 'email', value: m[0] });
  }
  // Digit runs inside a long hex digest (a cassette key: 32+ hex characters) are not cards; a
  // card number glued to letters (`card4539…`) still is.
  const hexRuns = [...text.matchAll(/[0-9a-f]{32,}/gi)].map((h) => [
    h.index,
    h.index + h[0].length,
  ]);
  const inHex = (start: number, end: number) =>
    hexRuns.some(([a = 0, b = 0]) => start >= a && end <= b);
  for (const m of text.matchAll(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g)) {
    if (inHex(m.index, m.index + m[0].length)) continue;
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits) && !TEST_CARDS.has(digits)) {
      out.push({ kind: 'card', value: m[0] });
    }
  }
  for (const m of text.matchAll(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g)) {
    const iban = m[0].replace(/ /g, '');
    if (iban.length >= 15 && iban.length <= 34 && ibanValid(iban) && !EXAMPLE_IBANS.has(iban)) {
      out.push({ kind: 'iban', value: m[0] });
    }
  }
  return out;
}

/** Dataset files under the evals directory (JSONL, markdown, cassettes; not gate config). */
export function datasetFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== 'ci') walk(p);
      } else if (/\.(jsonl|md|json)$/.test(name) && !/^(thresholds|baseline.*)\.json$/.test(name)) {
        out.push(p);
      }
    }
  };
  walk(root);
  return out.sort();
}

export function lintDatasets(root: string): { file: string; finding: PiiFinding }[] {
  return datasetFiles(root).flatMap((file) =>
    findPii(readFileSync(file, 'utf8')).map((finding) => ({
      file: relative(root, file),
      finding,
    })),
  );
}
