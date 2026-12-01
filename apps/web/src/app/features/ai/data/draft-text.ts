import { type AiDraft } from '@resolve/shared';

export type AiCitation = AiDraft['citations'][number];

export type DraftPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'cite'; readonly n: number; readonly citation: AiCitation | null };

export interface DraftSentence {
  readonly parts: readonly DraftPart[];
  /** Carries at least one citation marker that matches a source. */
  readonly cited: boolean;
  /** Greetings, sign-offs and very short lines: no source expected. */
  readonly trivial: boolean;
}

export interface DraftParagraph {
  readonly sentences: readonly DraftSentence[];
}

const MARKER = /\[(\d{1,3})\]/g;
/** A sentence ends at . ! ? (plus any citation markers right after it), then whitespace. */
const SENTENCE_BREAK = /(?<=[.!?](?:\s*\[\d{1,3}\])*)\s+(?=\S)/;
const SOCIAL =
  /^(hi|hello|hey|dear|thanks|thank you|many thanks|best|kind regards|regards|cheers|sincerely|warm regards)\b/i;

/** What the customer receives: the agent-facing markers removed (mirrors the API). */
export function stripCitationMarkers(text: string): string {
  return text
    .replace(/\s?\[\d{1,3}\]/g, '')
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .trim();
}

function parseSentence(raw: string, byN: ReadonlyMap<number, AiCitation>): DraftSentence {
  const parts: DraftPart[] = [];
  let last = 0;
  let cited = false;
  for (const m of raw.matchAll(MARKER)) {
    const index = m.index;
    if (index > last) parts.push({ kind: 'text', text: raw.slice(last, index) });
    const n = Number(m[1]);
    const citation = byN.get(n) ?? null;
    if (citation) cited = true;
    parts.push({ kind: 'cite', n, citation });
    last = index + m[0].length;
  }
  if (last < raw.length) parts.push({ kind: 'text', text: raw.slice(last) });
  const plain = stripCitationMarkers(raw);
  const words = plain.split(/\s+/).filter(Boolean).length;
  return { parts, cited, trivial: words < 5 || SOCIAL.test(plain) };
}

/**
 * Splits a draft body into paragraphs and sentences, with each `[n]` marker resolved against
 * the draft's numbered sources. A marker without a source stays visible as invalid.
 */
export function parseDraft(body: string, citations: readonly AiCitation[]): DraftParagraph[] {
  const byN = new Map(citations.map((c) => [c.n, c]));
  return body
    .split(/\n{2,}|\n(?=\S)/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({
      sentences: p
        .split(SENTENCE_BREAK)
        .filter((s) => s.trim())
        .map((s) => parseSentence(s, byN)),
    }));
}

/** Sentences that state something without a source (excluding greetings and sign-offs). */
export function uncitedCount(paragraphs: readonly DraftParagraph[]): number {
  return paragraphs.reduce(
    (sum, p) => sum + p.sentences.filter((s) => !s.cited && !s.trivial).length,
    0,
  );
}

/** True when at least one sentence carries a citation that matches a source. */
export function hasSourcedSentence(paragraphs: readonly DraftParagraph[]): boolean {
  return paragraphs.some((p) => p.sentences.some((s) => s.cited));
}
