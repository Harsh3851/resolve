import type { AiDraftFlag } from '@resolve/shared';

/*
 * Ground check for drafts (ARCHITECTURE 10, step 6). Every citation marker `[n]` must point at a
 * source that was actually retrieved and shown to the model; markers that do not are removed and
 * flagged. Every factual sentence must carry at least one valid marker; greetings, empathy,
 * questions and hand-off lines are exempt. The counts feed the draft, the AI call log and the
 * evals (citation validity rate, uncited-claim rate).
 */

const MARKER = /\[(\d{1,3})\]/g;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>()\]]+/gi;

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

/** True for a sentence that asserts something checkable (and so needs a citation). */
export function isFactualSentence(sentence: string): boolean {
  const plain = sentence.replace(MARKER, '').trim();
  if (plain.endsWith('?')) return false;
  if (plain.split(/\s+/).filter(Boolean).length < 5) return false;
  return !NON_FACTUAL.some((re) => re.test(plain));
}

export interface GroundingResult {
  /** Body with invalid markers removed. */
  body: string;
  flags: AiDraftFlag[];
  factualSentences: number;
  citedSentences: number;
  citationMarkers: number;
  validMarkers: number;
  /** Source numbers actually cited (valid ones). */
  cited: number[];
}

export function checkGrounding(
  reply: string,
  sourceCount: number,
  /** Text the reply may legitimately quote links from (sources and the ticket). */
  allowedLinkText: string,
): GroundingResult {
  let citationMarkers = 0;
  let validMarkers = 0;
  const cited = new Set<number>();
  const body = reply
    .replace(MARKER, (m, raw: string) => {
      citationMarkers++;
      const n = Number(raw);
      if (n >= 1 && n <= sourceCount) {
        validMarkers++;
        cited.add(n);
        return m;
      }
      return '';
    })
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  let factualSentences = 0;
  let citedSentences = 0;
  // A marker written after the full stop ("... address. [1]") belongs to that sentence.
  const attached = body.replace(
    /([.!?])((?:\s*\[\d{1,3}\])+)/g,
    (_m, stop: string, marks: string) => `${marks.replace(/\s+/g, ' ')}${stop}`,
  );
  for (const sentence of splitSentences(attached)) {
    if (!isFactualSentence(sentence)) continue;
    factualSentences++;
    if (/\[\d{1,3}\]/.test(sentence)) citedSentences++;
  }
  const flags: AiDraftFlag[] = [];
  if (validMarkers < citationMarkers) flags.push('invalid_citations');
  if (citedSentences < factualSentences) flags.push('uncited_claims');
  const allowed = allowedLinkText.toLowerCase();
  const links = body.match(URL) ?? [];
  if (links.some((l) => !allowed.includes(l.toLowerCase().replace(/[.,;:!?]+$/, '')))) {
    flags.push('unexpected_link');
  }
  return {
    body,
    flags,
    factualSentences,
    citedSentences,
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
