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
}

export const REASON_LABELS: Record<string, string> = {
  uncited: 'no source',
  unsupported_citation: 'source does not support it',
  unsupported_commitment: 'promises something the sources do not',
  credential_request: 'asks for credentials',
  unexpected_link: 'link not in the sources or the ticket',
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
      });
    }
  }
  if (
    draft.flags.includes('unexpected_link') &&
    !items.some((i) => i.reasons.includes('unexpected_link'))
  ) {
    items.push({
      key: 'link',
      text: 'The reply contains a link that is not in the sources or the ticket.',
      reasons: ['unexpected_link'],
      issueIndex: null,
      heldBack: false,
      inText: false,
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
  if (item.inText) return normal(text).includes(normal(item.text));
  if (item.reasons.includes('unexpected_link') && item.issueIndex === null)
    return /https?:\/\//i.test(text);
  return true;
}

/** "High", "Medium" or "Low": the model's own estimate, not a calibrated probability (M4). */
export function band(confidence: number | null): string {
  if (confidence === null) return 'Unknown';
  if (confidence >= 0.8) return 'High';
  if (confidence >= 0.5) return 'Medium';
  return 'Low';
}
