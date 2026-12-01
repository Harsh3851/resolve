import type { SensitiveTopic } from '@resolve/shared';

/*
 * Free, code-only gates of AI-first widget chat (ADR-0019): an explicit request for a person
 * (English, Hinglish, Devanagari), workspace sensitive topics, frustration (lexicon, shouting,
 * the same question again) and a model sentence claiming to be human. They run before any LLM
 * call, so every handover they cause costs zero tokens. The fixed triggers here are not
 * configuration and tenants cannot switch them off; false positives ("I don't need an agent")
 * are accepted because handing over is the safe failure.
 */

/** NFKC, lower case, punctuation to spaces, whitespace collapsed (Devanagari kept as is). */
export function normaliseText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Word boundary that also works for Devanagari (JS `\b` only knows ASCII word characters). */
const B = '(?<![\\p{L}\\p{N}\\p{M}])';
const E = '(?![\\p{L}\\p{N}\\p{M}])';
const re = (body: string) => new RegExp(`${B}(?:${body})${E}`, 'u');

const HUMAN_REQUEST: readonly RegExp[] = [
  // English
  re(
    '(?:talk|speak|chat|connect)(?: me)? (?:to|with) (?:a |an |some )?(?:human|person|agent|someone|somebody|representative|rep|executive|operator|support(?: team)?|customer (?:care|service))',
  ),
  re('(?:real|live|actual) (?:person|human|agent)'),
  re('human please|agent please|person please'),
  re('customer care'),
  re('call me(?: back)?'),
  re(
    'i (?:want|need) (?:a |an |to talk to a |to speak to a |to speak with a )?(?:human|person|agent)',
  ),
  // Hinglish
  re(
    '(?:agent|insaan|insan|human|banda|bande|kisi|customer care|executive)(?: se)? baat(?: karni hai| karwao| karao| karna hai| karado| kara do)?',
  ),
  re('agent chahiye|insaan chahiye|insan chahiye|human chahiye|real person chahiye'),
  re('call karo|call kar do|call kardo'),
  re('kisi se baat karwa(?:o|do)'),
  // Hindi (Devanagari)
  re('(?:इंसान|इन्सान|एजेंट|किसी|कस्टमर केयर)(?: से)? बात'),
  re('एजेंट चाहिए|इंसान चाहिए'),
  re('कॉल करो|कॉल कर दो'),
];

/** The matched human-request phrase (at most 60 characters), or null. */
export function matchHumanRequest(text: string): string | null {
  const norm = normaliseText(text);
  for (const pattern of HUMAN_REQUEST) {
    const m = pattern.exec(norm);
    if (m) return m[0].slice(0, 60);
  }
  return null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** First enabled topic with a keyword in the text (whole words, normalised), or null. */
export function matchSensitiveTopic(
  text: string,
  topics: readonly SensitiveTopic[],
): { id: string; matched: string } | null {
  const norm = normaliseText(text);
  for (const topic of topics) {
    if (!topic.enabled) continue;
    for (const keyword of topic.keywords) {
      const k = normaliseText(keyword);
      if (k.length < 2) continue;
      // `harass` also matches "harassed" / "harassment" (common English inflections only).
      if (re(`${escapeRe(k)}(?:s|es|ed|ing|ment|ments|er|ers)?`).test(norm)) {
        return { id: topic.id, matched: k.slice(0, 60) };
      }
    }
  }
  return null;
}

const FRUSTRATION: readonly RegExp[] = [
  re(
    'useless|not helpful|unhelpful|this is not working|this isn t working|not working at all|worst|ridiculous|waste of time|stupid bot|dumb bot|pathetic',
  ),
  re('bakwas|bekaar|bekar|faltu|kya bakwas hai|samajh nahi aa raha|pagal'),
  re('बकवास|बेकार'),
];

const tokens = (text: string): Set<string> =>
  new Set(
    normaliseText(text)
      .split(' ')
      .filter((t) => t.length > 0),
  );

/** Token Jaccard similarity of two messages after normalisation (0..1). */
export function jaccard(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (x.size === 0 && y.size === 0) return 1;
  let both = 0;
  for (const t of x) if (y.has(t)) both++;
  return both / (x.size + y.size - both);
}

/**
 * Frustration signal on the latest visitor message: a lexicon hit, or the same question as the
 * one the previous AI answer replied to (Jaccard >= 0.8). Shouting (>= 70 % upper case over at
 * least 12 letters) counts only together with a lexicon hit. Returns the matched phrase.
 */
export function matchFrustration(
  latest: string,
  previousAnswered: string | null,
): { kind: 'lexicon' | 'repeat' | 'shouting'; matched: string } | null {
  const norm = normaliseText(latest);
  let hit: string | null = null;
  for (const pattern of FRUSTRATION) {
    const m = pattern.exec(norm);
    if (m) {
      hit = m[0].slice(0, 60);
      break;
    }
  }
  if (hit) {
    const letters = latest.match(/\p{L}/gu) ?? [];
    const upper = latest.match(/\p{Lu}/gu) ?? [];
    const shouting = letters.length >= 12 && upper.length / letters.length >= 0.7;
    return { kind: shouting ? 'shouting' : 'lexicon', matched: hit };
  }
  if (previousAnswered !== null && jaccard(latest, previousAnswered) >= 0.8) {
    return { kind: 'repeat', matched: norm.slice(0, 60) };
  }
  return null;
}

const HUMAN_CLAIM =
  /(?<![\p{L}\p{N}])(?:i am|i'm|im) (?:a )?(?:human|real person|not (?:a |an )?(?:bot|ai|robot))(?![\p{L}\p{N}])|main insaan hoon|main insan hoon|मैं इंसान/iu;

/** A model sentence claiming to be a person (disclosure is code-owned; this is a hard stop). */
export function claimsHuman(sentence: string): boolean {
  return HUMAN_CLAIM.test(sentence.normalize('NFKC').replace(/[’`]/g, "'"));
}
