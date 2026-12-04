import type { AiDraftFlag } from '@resolve/shared';
import { parse as parseDomain } from 'tldts';
import { polarityConflict, type EntailmentPair, type EntailmentVerdict } from './entailment.js';
import { CREDENTIAL_REQUEST, POLICY_CLAIM, supportedBy, unsupportedCommitments } from './policy.js';

/*
 * Ground check for drafts (ARCHITECTURE 10, step 6), sentence by sentence. Every citation must
 * point at a source that was actually retrieved and shown to the model; others are removed and
 * flagged. A factual sentence without a valid citation is removed from the draft; greetings,
 * empathy, questions and hand-off lines are exempt. The counts feed the draft, the AI call log
 * and the evals (model citation coverage, removed-sentence rate, citation validity).
 */

const MARKER = /\[(\d{1,3})\]/g;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>()\]]+/gi;
const EMAIL = /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g;
const PHONE = /\+?\d[\d ().-]{7,18}\d/g;
/** Any `label.tld` shape (with an optional path); validated against the public suffix list. */
const BARE_DOMAIN =
  /(?<![\w@.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}(?:\/[^\s<>()\]]*)?/gi;
/** Reserved names used in documentation and tests count as domains too. */
const RESERVED_TLD = /\.(?:example|test|invalid|localhost)$/i;

/** Host of a URL, e-mail address or bare domain, or null when it is not a real domain. */
export function linkHost(link: string): string | null {
  const raw = link
    .replace(/^[\w.+-]+@/, '')
    .replace(/^(?:https?:\/\/)?/i, '')
    .split(/[/?#:]/)[0]
    ?.toLowerCase()
    .replace(/\.+$/, '');
  if (!raw?.includes('.')) return null;
  if (RESERVED_TLD.test(raw)) return raw;
  const p = parseDomain(raw);
  return p.isIcann && p.domain ? raw : null;
}

/** True when the host is an allowlisted domain or one of its subdomains. */
export function hostAllowed(host: string, domains: readonly string[]): boolean {
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Links (URLs, e-mail addresses, bare domains) in a sentence, as hosts. */
export function linkHosts(text: string): string[] {
  const found = [
    ...(text.match(URL) ?? []),
    ...(text.match(EMAIL) ?? []),
    ...(text.replace(URL, ' ').replace(EMAIL, ' ').match(BARE_DOMAIN) ?? []),
  ];
  return found.map(linkHost).filter((h): h is string => h !== null);
}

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

/** A list item ("- step", "2. step"): kept on its own line, in its own style. */
const LIST_ITEM = /^(?:[-*\u2022\u2013]|\d{1,2}[.)])\s+\S/u;
/**
 * Closing quotes and brackets that may follow a sentence's own final punctuation, Latin and CJK
 * (\u300D \u300F corner brackets, fullwidth parenthesis and square bracket, \u3011 \u300B \u3009).
 */
const CLOSERS = /["'\u201D\u2019\u00BB)\]\u300D\u300F\uFF09\uFF3D\u3011\u300B\u3009]+$/u;
/**
 * Marks that end a sentence: ".", "!", "?", the ellipsis, and their forms in other scripts (CJK
 * \u3002 \uFF01 \uFF1F \uFF0E, Devanagari danda, Arabic question mark and full stop, Armenian
 * \u0589, Ethiopic \u1362 \u1367 \u1368).
 */
const TERMINATORS =
  '.!?\u2026\u3002\uFF01\uFF1F\uFF0E\u0964\u0965\u061F\u06D4\u0589\u1362\u1367\u1368';
/**
 * Marks after which the text runs on into what follows: ":", ";", "," and their fullwidth, CJK
 * (\u3001) and Arabic (\u060C \u061B) forms.
 */
const CONTINUERS = ':;,\uFF1A\uFF1B\uFF0C\u3001\u060C\u061B';
/** The text already ends a sentence or is written to run on: nothing is added. */
const ENDS = new RegExp(`[${TERMINATORS}${CONTINUERS}]$`, 'u');
/** Ends in an emoji (also a keycap or one with a variation selector): no stop after it. */
const ENDS_IN_EMOJI = /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\u20E3)$/u;
/** A sentence's final marks, which citation markers go in front of (withMarkers). */
const FINAL_MARKS = new RegExp(`^(.*?)([${TERMINATORS}:\uFF1A]*)$`, 'su');
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** Scripts written without a sentence-final mark: a space separates sentences. */
const UNPUNCTUATED = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * The sentence with a full stop when the model left it open. Models write the items of a
 * `sentences` list without the final mark now and then ("... of the first payment", `select
 * "Request refund"`), and joined with spaces such items run into each other. The words are
 * never changed: the stop goes after any closing quote or bracket (`"Request refund".`), a
 * sentence that already ends in ".", "!", "?", ":", ";", "," or an ellipsis, in any script (also
 * inside the closing quote: `"Request refund."`), is returned as it is, and so are a list item
 * and a sentence that ends in an emoji ("Thanks! 🎉").
 */
export function withFullStop(sentence: string): string {
  const text = sentence.trimEnd();
  const core = text.replace(CLOSERS, '').trimEnd();
  if (core === '' || ENDS.test(core) || ENDS_IN_EMOJI.test(core) || LIST_ITEM.test(text)) {
    return text;
  }
  const letters = core.match(/\p{L}/gu);
  const last = letters?.at(-1) ?? '';
  if (UNPUNCTUATED.test(last)) return text;
  return `${text}${CJK.test(last) ? '\u3002' : '.'}`;
}

/** List items keep their lines; everything else flows as one paragraph. */
function separator(before: string, after: string): string {
  return LIST_ITEM.test(before) || LIST_ITEM.test(after) ? '\n' : ' ';
}

/**
 * Finished sentences as one text (see `separator`). With `greeting`, an opening line that ends
 * in a comma ("Hi Priya,") stands alone above the rest: that is how a mail starts. Only the
 * first sentence is ever treated so; a later clause that ends in a comma runs on.
 */
function flow(sentences: readonly string[], opts: { greeting?: boolean } = {}): string {
  let out = '';
  let previous = '';
  let count = 0;
  for (const sentence of sentences) {
    if (sentence === '') continue;
    const afterGreeting = opts.greeting === true && count === 1 && /[,\uFF0C]$/u.test(previous);
    const gap = afterGreeting ? '\n\n' : separator(previous, sentence);
    out += count === 0 ? sentence : `${gap}${sentence}`;
    previous = sentence;
    count += 1;
  }
  return out;
}

/**
 * Sentences as one text: each closed with a full stop where it lacks one (withFullStop). For
 * chat answers: no greeting paragraph, a unit that ends in a comma runs on into the next.
 */
export function joinSentences(sentences: readonly string[]): string {
  return flow(sentences.map((s) => withFullStop(s.trim())));
}

/**
 * The form of a sentence under which a judge verdict is stored and found again. The reply body
 * carries the sentence closed with a full stop (withFullStop), so the sentence as the model
 * wrote it and the same sentence read back from an edited body must give the same key.
 */
export function sentenceKey(sentence: string): string {
  return withFullStop(sentence.trim());
}

/**
 * Judge verdicts for the sentences of `text` (an edited reply), by sentence index: a sentence
 * the judge already saw keeps its verdict, whether or not it gained its full stop since.
 */
export function verdictsForText(
  text: string,
  known: Iterable<{ text: string; verdict: EntailmentVerdict }>,
): Map<number, EntailmentVerdict> {
  const byKey = new Map<string, EntailmentVerdict>();
  for (const k of known) byKey.set(sentenceKey(k.text), k.verdict);
  const verdicts = new Map<number, EntailmentVerdict>();
  draftUnits(text).forEach((u, index) => {
    const verdict = byKey.get(sentenceKey(u.text));
    if (verdict) verdicts.set(index, verdict);
  });
  return verdicts;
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
  const m = FINAL_MARKS.exec(text);
  return `${m?.[1] ?? text} ${marks}${m?.[2] ?? ''}`;
}

export type SentenceIssueReason =
  | 'uncited'
  | 'unsupported_citation'
  | 'unsupported_commitment'
  | 'credential_request'
  | 'unexpected_link'
  /** Draft-level: the customer text or a passage looked like an injection (index 999). */
  | 'injection_suspected'
  /** The entailment judge found the sentence contradicts its passage (blocked). */
  | 'contradicted'
  /** A policy-type claim (refund, approval, timeline, price, account action) without a verified source. */
  | 'unverified_policy_claim';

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
  contradicted: 'contradicted_source',
  unverified_policy_claim: 'unverified_policy',
};

/** Reasons that mean the claim itself failed the ground check (not just needs a second look). */
export const isClaimFailure = (r: SentenceIssueReason): boolean =>
  r === 'uncited' || r === 'unsupported_citation' || r === 'contradicted';

export interface GroundingOptions {
  /** Domains drafts may link to (subdomains included). Links elsewhere are held back. */
  linkDomains?: readonly string[];
  /** Source numbers whose article is a verified policy at the cited version. */
  verifiedSources?: ReadonlySet<number>;
  /** Entailment judge verdicts per sentence index (absent: judge not run or unavailable). */
  verdicts?: ReadonlyMap<number, EntailmentVerdict>;
}

/** Sentences of a draft as the checks number them (markers moved into `sources`). */
export function draftUnits(draft: string | readonly DraftSentence[]): DraftSentence[] {
  return (typeof draft === 'string' ? sentencesFromReply(draft) : draft)
    .map(normalise)
    .filter((u) => u.text.length > 0);
}

/** The cited factual sentences of a draft with their passages: what the judge checks. */
export function entailmentPairs(
  draft: string | readonly DraftSentence[],
  sources: readonly { n: number; text: string }[],
): EntailmentPair[] {
  const byNumber = new Map(sources.map((s) => [s.n, s.text]));
  const pairs: EntailmentPair[] = [];
  draftUnits(draft).forEach((u, index) => {
    const passages = u.sources.flatMap((n) => {
      const t = byNumber.get(n);
      return t === undefined ? [] : [t];
    });
    if (passages.length > 0 && isFactualSentence(u.text)) {
      pairs.push({ index, claim: u.text, passages });
    }
  });
  return pairs;
}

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
  options: GroundingOptions = {},
): GroundingResult {
  const units = draftUnits(draft);
  const byNumber = new Map(sources.map((s) => [s.n, s.text]));
  const customerLower = customerText.toLowerCase();
  const domains = options.linkDomains ?? [];
  const verified = options.verifiedSources ?? new Set<number>();
  const verifiedText = sources
    .filter((s) => verified.has(s.n))
    .map((s) => s.text)
    .join('\n');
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
        const verdict = options.verdicts?.get(index);
        const conflict = polarityConflict(u.text, passages);
        if (verdict === 'contradicted') reasons.push('contradicted');
        else if (verdict === 'supported') {
          // The judge rescues paraphrases and other languages, unless the heuristic disagrees.
          if (conflict) reasons.push('unsupported_citation');
        } else if (verdict === 'unsupported' || conflict || !supportedBy(u.text, passages)) {
          reasons.push('unsupported_citation');
        }
        // High-risk claims need a verified policy article behind every cited passage (R1).
        if (POLICY_CLAIM.test(u.text) && !valid.every((n) => verified.has(n))) {
          reasons.push('unverified_policy_claim');
        }
      }
    }
    if (unsupportedCommitments(u.text, passages).length > 0 && !reasons.includes('uncited')) {
      reasons.push('unsupported_commitment');
    }
    if (CREDENTIAL_REQUEST.test(u.text)) reasons.push('credential_request');
    // Links only to allowlisted workspace domains (or echoing the customer's own link); a link
    // that merely appears in a passage is not enough (R1). Phone numbers: the customer's own or
    // one in a verified policy article.
    const hostsOk = linkHosts(u.text).every(
      (h) => hostAllowed(h, domains) || customerLower.includes(h),
    );
    const phonesOk = (u.text.match(PHONE) ?? []).every((p) => {
      const digits = p.replace(/\D/g, '');
      return (
        customerText.replace(/\D/g, '').includes(digits) ||
        verifiedText.replace(/\D/g, '').includes(digits)
      );
    });
    if (!hostsOk || !phonesOk) reasons.push('unexpected_link');
    if (reasons.length > 0) {
      issues.push({ index, text: u.text, reasons });
      for (const r of reasons) flags.add(REASON_FLAG[r]);
      return;
    }
    for (const n of valid) cited.add(n);
    // Closed with a full stop first, so the markers sit before it: "... 5 days [2]."
    kept.push(withMarkers(withFullStop(u.text), valid));
  });
  // A greeting line ("Hi Priya,") stays on its own line; the rest flows as one paragraph.
  const body = flow(kept, { greeting: true }).trim();
  if (validMarkers < citationMarkers) flags.add('invalid_citations');
  return {
    body,
    flags: [...flags],
    issues,
    factualSentences,
    citedSentences,
    removedSentences: issues.filter((i) => i.reasons.some(isClaimFailure)).length,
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
