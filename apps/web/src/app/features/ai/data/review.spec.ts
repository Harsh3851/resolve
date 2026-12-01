import { type AiDraft } from '@resolve/shared';
import { reviewComplete } from '../ai-review.component';
import { type ReviewItem, blocking, reviewItems, unresolved } from './review';

function item(items: readonly ReviewItem[], index: number): ReviewItem {
  const found = items.find((i) => i.issueIndex === index);
  if (!found) throw new Error(`no item for issue ${String(index)}`);
  return found;
}

const CONTRADICTED = 'Monthly plans are refundable at any time.';

const draft = (overrides: Partial<AiDraft> = {}): AiDraft =>
  ({
    body: 'Refunds take 5 business days.[1]',
    flags: [],
    citations: [
      {
        n: 1,
        chunkId: 'c1',
        documentId: 'd1',
        title: 'Refund policy',
        anchor: null,
        snippet: 'Refunds are processed within 5 business days.',
        similarity: 0.8,
        verified: true,
      },
    ],
    issues: [
      { index: 2, text: CONTRADICTED, reasons: ['contradicted'] },
      {
        index: 3,
        text: 'You are approved for a full credit.',
        reasons: ['unverified_policy_claim'],
      },
    ],
    ...overrides,
  }) as unknown as AiDraft;

describe('review items (Phase 5 final-check reasons)', () => {
  it('a held-back contradicted sentence only needs a tick while it stays out of the reply', () => {
    const items = reviewItems(draft());
    const contradicted = item(items, 2);
    expect(contradicted.blocked).toBeTrue();
    expect(contradicted.heldBack).toBeTrue();
    // Sent as proposed: held back, so acknowledging it is enough.
    expect(blocking(contradicted, null)).toBeFalse();
    const acks = new Set(items.map((i) => i.key));
    const base = {
      items,
      acks,
      injection: false,
      injectionAck: false,
      unverified: false,
      confirmed: false,
    };
    expect(reviewComplete({ ...base, text: null })).toBeTrue();
    // An edit that keeps it is blocked whatever is ticked; rewriting it clears the block.
    const kept = `Refunds take 5 business days. ${CONTRADICTED}`;
    expect(blocking(contradicted, kept)).toBeTrue();
    expect(reviewComplete({ ...base, text: kept })).toBeFalse();
    const rewritten = 'Refunds take 5 business days. Monthly plans are not refundable.';
    expect(unresolved(contradicted, rewritten)).toBeFalse();
    expect(reviewComplete({ ...base, text: rewritten })).toBeTrue();
  });

  it('an unverified policy claim needs an acknowledgement, edited or not', () => {
    const items = reviewItems(draft());
    const claim = item(items, 3);
    expect(claim.blocked).toBeFalse();
    expect(unresolved(claim, null)).toBeTrue();
    expect(unresolved(claim, 'Anything else.')).toBeTrue();
  });

  it('draft flags without a matching sentence issue still surface as items', () => {
    const items = reviewItems(
      draft({
        issues: [],
        flags: ['contradicted_source', 'unverified_policy'],
      }),
    );
    expect(items.map((i) => i.reasons[0])).toEqual(['contradicted', 'unverified_policy_claim']);
  });
});
