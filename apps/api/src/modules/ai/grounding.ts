import type { AiDraftFlag } from '@resolve/shared';
import { CREDENTIAL_REQUEST, supportedBy, unsupportedCommitments } from './policy.js';

/*
 * Ground check for drafts (ARCHITECTURE 10, step 6), sentence by sentence. Every citation must
 * point at a source that was actually retrieved and shown to the model; others are removed and
 * flagged. A factual sentence without a valid citation is removed from the draft; greetings,
 * empathy, questions and hand-off lines are exempt. The counts feed the draft, the AI call log
 * and the evals (model citation coverage, removed-sentence rate, citation validity).
 */

const MARKER = /\[(\d{1,3})\]/g;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>()\]]+/gi;
/** E-mail addresses, phone numbers and bare domains also count as "links" for the source check. */
const CONTACT =
  /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+|\+?\d[\d ().-]{7,18}\d|\b[a-z0-9-]{2,63}\.(?:com|net|org|io|co|example|info|biz|app|dev|xyz|me|link|click)(?:\/[^\s<>()\]]*)?/gi;

/** Sentences that state no fact: greetings, thanks, apologies, closings, hand-offs. */
const NON_FACTUAL = [
  /^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening)|greetings)\b/i,
  /^(?:thanks?|thank you|many thanks|cheers|best|kind regards|regards|warm regards|sincerely)\b/i,
  /^(?:we(?:'re| are)|i(?:'m| am)) (?:sorry|so sorry|really sorry)\b/i,
  /^sorry\b/i,
  /\b(?:let (?:us|me) know|feel free|happy to help|glad to help|hope (?:this|that) helps|reach out|any (?:other|further) questions)\b/i,
  /\b(?:a (?:teammate|team member|colleague|specialist|member of our team)|someone from (?:our|the) team|we) will (?:follow up|get back|look into|be in touch|reply)\b/i,
  /\b(?:thanks|thank you) for (?:reaching out|contacting|your (?:patience|message|email|question))\b/i,
  /\b(?:i|we) understand (?:how|that|your)\b/i,
];

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Commitment and fact signals: amounts, numbers, time frames and money words. A sentence with one
 * of them always needs a citation, whatever its length or pleasantries ("Refund approved today.",
 * "We will follow up with a refund of $500 tomorrow, let me know if ...").
 */
const COMMITMENT =
  /\d|[$€£₹]|\b(?:refund\w*|credit\w*|discount\w*|approv\w*|charg\w*|cancel\w*|compensat\w*|guarantee\w*|free of charge|waiv\w*|deadline|tomorrow|today|tonight|within|days?|hours?|weeks?|months?|price\w*|fees?|invoice\w*|policy|policies)\b/i;

/** True for a sentence that asserts something checkable (and so needs a citation). */
export function isFactualSentence(sentence: string): boolean {
  const plain = sentence.replace(MARKER, '').trim();
  if (plain.endsWith('?')) return false;
  // Placeholders ([NAME_1]) carry digits that are not amounts.
  if (COMMITMENT.test(plain.replace(/\[[A-Z]+_\d{1,4}\]/g, 'X'))) return true;
  if (plain.split(/\s+/).filter(Boolean).length < 5) return false;
  return !NON_FACTUAL.some((re) => re.test(plain));
}

export interface GroundingResult {
  /** Body with only supported sentences (markers re-attached), invalid markers removed. */
  body: string;
  flags: AiDraftFlag[];
  /** Factual sentences the model wrote (before removal). */
  factualSentences: number;
  /** Factual sentences with at least one valid citation (these are kept). */
  citedSentences: number;
  /** Factual sentences without a valid, supporting citation (held back from the body). */
  removedSentences: number;
  /** Sentences held back from the body, with the reasons (the approver must acknowledge them). */
  issues: SentenceIssue[];
  citationMarkers: number;
  validMarkers: number;
  /** Source numbers actually cited (valid ones). */
  cited: number[];
}

/** One sentence of a draft with the source numbers it claims. */
export interface DraftSentence {
  text: string;
  sources: readonly number[];
}

/** Splits a free-text reply into sentences, moving inline `[n]` markers into `sources`. */
export function sentencesFromReply(reply: string): DraftSentence[] {
  // A marker written after the full stop ("... address. [1]") belongs to that sentence.
  const attached = reply.replace(
    /([.!?])((?:\s*\[\d{1,3}\])+)/g,
    (_m, stop: string, marks: string) => `${marks.replace(/\s+/g, ' ')}${stop}`,
  );
  return splitSentences(attached).map((text) => ({ text, sources: [] }));
}

/** Text without markers; markers inside the text are added to the sentence's sources. */
function normalise(sentence: DraftSentence): DraftSentence {
  const sources = [...sentence.sources];
  const text = sentence.text
    .replace(MARKER, (_m, raw: string) => {
      sources.push(Number(raw));
      return '';
    })
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { text, sources: [...new Set(sources)] };
}

/** "Refunds take 5 days." + [2] -> "Refunds take 5 days [2]." */
function withMarkers(text: string, sources: readonly number[]): string {
  if (sources.length === 0) return text;
  const marks = sources.map((n) => `[${String(n)}]`).join('');
  const m = /^(.*?)([.!?:]*)$/s.exec(text);
  return `${m?.[1] ?? text} ${marks}${m?.[2] ?? ''}`;
}

export type SentenceIssueReason =
  | 'uncited'
  | 'unsupported_citation'
  | 'unsupported_commitment'
  | 'credential_request'
  | 'unexpected_link'
  /** Draft-level: the customer text or a passage looked like an injection (index 999). */
  | 'injection_suspected';

/** A sentence the checks held back from the body; the approver must review it. */
export interface SentenceIssue {
  index: number;
  /** The sentence as the model wrote it (PII placeholders still masked). */
  text: string;
  reasons: SentenceIssueReason[];
}

const REASON_FLAG: Readonly<Record<SentenceIssueReason, AiDraftFlag>> = {
  uncited: 'uncited_claims',
  unsupported_citation: 'unsupported_citation',
  unsupported_commitment: 'unsupported_commitment',
  credential_request: 'credential_request',
  unexpected_link: 'unexpected_link',
  injection_suspected: 'injection_suspected',
};

/**
 * Ground check and output policy at sentence level (ARCHITECTURE 10, step 6). Each sentence
 * keeps only citations of offered sources (others: `invalid_citations`). A sentence is held back
 * from the body, and listed as an issue the approver must acknowledge, when it is factual
 * without a citation, cited but not supported by its passages (lexical entailment proxy), makes
 * a money/approval commitment its passages do not, asks for credentials, or contains a link,
 * address, phone or domain found neither in the offered passages nor in the customer's text.
 */
export function checkGrounding(
  draft: string | readonly DraftSentence[],
  sources: readonly { n: number; text: string }[],
  /** Text the reply may legitimately quote links from (the customer's messages). */
  customerText: string,
): GroundingResult {
  const units = (typeof draft === 'string' ? sentencesFromReply(draft) : draft)
    .map(normalise)
    .filter((u) => u.text.length > 0);
  const byNumber = new Map(sources.map((s) => [s.n, s.text]));
  const allowed = `${sources.map((s) => s.text).join('\n')}\n${customerText}`.toLowerCase();
  let citationMarkers = 0;
  let validMarkers = 0;
  let factualSentences = 0;
  let citedSentences = 0;
  const cited = new Set<number>();
  const kept: string[] = [];
  const issues: SentenceIssue[] = [];
  const flags = new Set<AiDraftFlag>();
  units.forEach((u, index) => {
    citationMarkers += u.sources.length;
    const valid = u.sources.filter((n) => byNumber.has(n));
    validMarkers += valid.length;
    const passages = valid.map((n) => byNumber.get(n) ?? '');
    const reasons: SentenceIssueReason[] = [];
    if (isFactualSentence(u.text)) {
      factualSentences++;
      if (valid.length === 0) reasons.push('uncited');
      else {
        citedSentences++;
        if (!supportedBy(u.text, passages)) reasons.push('unsupported_citation');
      }
    }
    if (unsupportedCommitments(u.text, passages).length > 0 && !reasons.includes('uncited')) {
      reasons.push('unsupported_commitment');
    }
    if (CREDENTIAL_REQUEST.test(u.text)) reasons.push('credential_request');
    const links = [...(u.text.match(URL) ?? []), ...(u.text.match(CONTACT) ?? [])];
    if (links.some((l) => !allowed.includes(l.toLowerCase().replace(/[.,;:!?)]+$/, '')))) {
      reasons.push('unexpected_link');
    }
    if (reasons.length > 0) {
      issues.push({ index, text: u.text, reasons });
      for (const r of reasons) flags.add(REASON_FLAG[r]);
      return;
    }
    for (const n of valid) cited.add(n);
    kept.push(withMarkers(u.text, valid));
  });
  // A greeting line ("Hi Priya,") stays on its own line; the rest flows as one paragraph.
  const body = kept
    .map((t, i) => (i < kept.length - 1 ? `${t}${t.endsWith(',') ? '\n\n' : ' '}` : t))
    .join('')
    .trim();
  if (validMarkers < citationMarkers) flags.add('invalid_citations');
  return {
    body,
    flags: [...flags],
    issues,
    factualSentences,
    citedSentences,
    removedSentences: issues.filter((i) =>
      i.reasons.some((r) => r === 'uncited' || r === 'unsupported_citation'),
    ).length,
    citationMarkers,
    validMarkers,
    cited: [...cited].sort((a, b) => a - b),
  };
}

/** Above this many cells the distance is computed on 6 000-char prefixes plus the length gap. */
const MAX_CELLS = 36_000_000;
const PREFIX = 6_000;

/** Levenshtein distance (two rows, bounded work: drafts are at most 6 000 characters). */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length * b.length > MAX_CELLS) {
    const tail = Math.abs(Math.max(0, a.length - PREFIX) - Math.max(0, b.length - PREFIX));
    return editDistance(a.slice(0, PREFIX), b.slice(0, PREFIX)) + tail;
  }
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length] ?? 0;
}

/** Normalised edit ratio: distance / length of the longer text (0 = unchanged, 1 = rewritten). */
export function editRatio(a: string, b: string, distance = editDistance(a, b)): number {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 0 : Math.round((distance / longest) * 1000) / 1000;
}
