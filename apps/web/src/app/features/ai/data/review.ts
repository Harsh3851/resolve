import { type AiDraft } from '@resolve/shared';
import { parseDraft, stripCitationMarkers } from './draft-text';

/** One thing a person must check before AI text is sent (Phase 5 web review H1/H2/M1). */
export interface ReviewItem {
  /** Stable key within one draft. Server issues use `s<index>`. */
  readonly key: string;
  readonly text: string;
  readonly reasons: readonly string[];
  /** Server issue index (sent as `acknowledgedIssues`), or null for client-detected items. */
  readonly issueIndex: number | null;
  /** Held back from the reply by the server (not in the text). */
  readonly heldBack: boolean;
  /** An unsourced sentence present in the text: removing or rewriting it resolves the item. */
  readonly inText: boolean;
  /**
   * Contradicts its cited source: it may stay held back (acknowledged) but can never be sent,
   * so an edited reply that still contains it is blocked until it is removed or rewritten.
   */
  readonly blocked: boolean;
}

export const REASON_LABELS: Record<string, string> = {
  uncited: 'no source',
  unsupported_citation: 'source does not support it',
  unsupported_commitment: 'promises something the sources do not',
  credential_request: 'asks for credentials',
  unexpected_link: 'link not in the sources or the ticket',
  contradicted: 'contradicts its source',
  unverified_policy_claim: 'policy claim without a verified policy article',
};

/** Draft flags that must surface as an item even when no sentence issue names them. */
const FLAG_ITEMS: Record<string, { reason: string; text: string }> = {
  unexpected_link: {
    reason: 'unexpected_link',
    text: 'The reply contains a link that is not in the sources or the ticket.',
  },
  contradicted_source: {
    reason: 'contradicted',
    text: 'A sentence contradicts the article it cites.',
  },
  unverified_policy: {
    reason: 'unverified_policy_claim',
    text: 'The reply states a refund, credit, approval, timeline, price or account action that no verified policy article backs.',
  },
};

interface ServerIssues {
  issues?: readonly { index: number; text: string; reasons: readonly string[] }[];
}

const normal = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Every item, never dropping one: the server's held-back issues, plus the client's unsourced
 * sentences still in the body (unless the server already lists the same sentence), plus an
 * unexpected-link item whenever the draft has that flag (review M1).
 */
export function reviewItems(draft: AiDraft): ReviewItem[] {
  const server = (draft as ServerIssues).issues ?? [];
  const items: ReviewItem[] = server.map((i) => ({
    key: `s${i.index}`,
    text: i.text,
    reasons: i.reasons,
    issueIndex: i.index,
    heldBack: true,
    inText: false,
    blocked: i.reasons.includes('contradicted'),
  }));
  const known = new Set(items.map((i) => normal(i.text)));
  let n = 0;
  for (const p of parseDraft(draft.body, draft.citations)) {
    for (const s of p.sentences) {
      if (s.cited || s.trivial) continue;
      const text = stripCitationMarkers(
        s.parts.map((x) => (x.kind === 'text' ? x.text : '')).join(''),
      );
      if (known.has(normal(text))) continue;
      items.push({
        key: `c${n++}`,
        text,
        reasons: ['uncited'],
        issueIndex: null,
        heldBack: false,
        inText: true,
        blocked: false,
      });
    }
  }
  for (const [flag, item] of Object.entries(FLAG_ITEMS)) {
    if (!(draft.flags as readonly string[]).includes(flag)) continue;
    if (items.some((i) => i.reasons.includes(item.reason))) continue;
    items.push({
      key: flag === 'unexpected_link' ? 'link' : flag,
      text: item.text,
      reasons: [item.reason],
      issueIndex: null,
      heldBack: false,
      inText: false,
      blocked: false,
    });
  }
  return items;
}

/**
 * Whether an item still needs an acknowledgement for this text (review H2): an edit resolves
 * only an unsourced sentence that is no longer in the text. Held-back sentences, an unexpected
 * link (while any link remains) and anything else always need the person's tick.
 */
export function unresolved(item: ReviewItem, text: string | null): boolean {
  if (text === null) return true;
  // A contradicted sentence matters only while it is in the text that would be sent.
  if (item.blocked) return normal(text).includes(normal(item.text));
  if (item.inText) return normal(text).includes(normal(item.text));
  if (item.reasons.includes('unexpected_link') && item.issueIndex === null)
    return /https?:\/\//i.test(text);
  return true;
}

/**
 * A contradicted sentence in the text that would be sent (an edit or the composer): no tick can
 * clear it; the API refuses it (422 DRAFT_CONTRADICTS_SOURCE) until it is removed or rewritten.
 */
export function blocking(item: ReviewItem, text: string | null): boolean {
  return item.blocked && text !== null && unresolved(item, text);
}

/** "High", "Medium" or "Low": the model's own estimate, not a calibrated probability (M4). */
export function band(confidence: number | null): string {
  if (confidence === null) return 'Unknown';
  if (confidence >= 0.8) return 'High';
  if (confidence >= 0.5) return 'Medium';
  return 'Low';
}

/**
 * Articles behind a draft's policy sentences that were held back because no verified policy
 * backs them: the draft's sources not marked verified at the cited version, one per article.
 */
export function unverifiedPolicySources(
  draft: AiDraft,
): { documentId: string; title: string; chunkId: string }[] {
  const server = (draft as ServerIssues).issues ?? [];
  const policyHeld =
    server.some((i) => i.reasons.includes('unverified_policy_claim')) ||
    (draft.flags as readonly string[]).includes('unverified_policy');
  if (!policyHeld) return [];
  const seen = new Set<string>();
  const out: { documentId: string; title: string; chunkId: string }[] = [];
  for (const c of draft.citations) {
    if (c.verified === true || seen.has(c.documentId)) continue;
    seen.add(c.documentId);
    out.push({ documentId: c.documentId, title: c.title, chunkId: c.chunkId });
  }
  return out;
}
