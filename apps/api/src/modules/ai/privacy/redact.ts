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

export type RedactionType = PiiEntity['type'] | 'ADDRESS' | 'NAME';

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

const PLACEHOLDER = /\[(EMAIL|CARD|IBAN|PHONE|POSTCODE|ADDRESS|NAME)_(\d{1,4})\]/g;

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
    const cleaned = input.replace(PLACEHOLDER, (_m, t: string, n: string) => `(${t} ${n})`);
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

  /** Re-inserts real values for this prompt's placeholders (cards/IBANs only partially). */
  restore(output: string): string {
    const byPlaceholder = new Map(this.entities.map((e) => [e.placeholder, e]));
    const restored = output.replace(PLACEHOLDER, (m, type: string) => {
      const e = byPlaceholder.get(m);
      // A name placeholder the prompt never issued (the model invented a greeting) is dropped.
      if (!e) return type === 'NAME' ? '\uE000' : m;
      if (e.type === 'CARD' || e.type === 'IBAN') {
        const tail = e.value.replace(/[\s-]/g, '').slice(-4);
        return `[${e.type === 'CARD' ? 'card' : 'account'} ending ${tail}]`;
      }
      return e.value;
    });
    return restored.replace(/ ?\uE000/g, '').replace(/ +([,.!?])/g, '$1');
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
