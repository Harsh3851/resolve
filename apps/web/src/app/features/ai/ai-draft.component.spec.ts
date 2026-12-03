import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type AiDraft } from '@resolve/shared';
import { AiDraftComponent, type DraftApproval } from './ai-draft.component';

const draft = (overrides: Partial<AiDraft> = {}): AiDraft =>
  ({
    id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    ticketId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
    status: 'proposed',
    body: 'Refunds take 5 business days.[1] We also refund shipping on every order.',
    noConfidentAnswer: false,
    flags: [],
    citations: [
      {
        n: 1,
        chunkId: 'c1',
        documentId: 'd1',
        title: 'Refund policy',
        anchor: null,
        snippet: 'Refunds are processed within 5 business days.',
        similarity: 0.82,
      },
    ],
    confidence: 0.8,
    grounding: {
      factualSentences: 2,
      citedSentences: 1,
      removedSentences: 0,
      citationMarkers: 1,
      validMarkers: 1,
    },
    provider: 'groq',
    model: 'm',
    promptVersion: 'draft-v3',
    outcome: null,
    finalText: null,
    editDistance: null,
    editRatio: null,
    decidedBy: null,
    decidedAt: null,
    rejectReason: null,
    sentMessageId: null,
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
    ...overrides,
  }) as AiDraft;

describe('AiDraftComponent', () => {
  function setup(d: AiDraft, extra: Record<string, unknown> = {}) {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(AiDraftComponent);
    fixture.componentRef.setInput('draft', d);
    fixture.componentRef.setInput('canApprove', true);
    for (const [k, v] of Object.entries(extra)) fixture.componentRef.setInput(k, v);
    const approvals: DraftApproval[] = [];
    fixture.componentInstance.approve.subscribe((a) => approvals.push(a));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const approve = (): HTMLButtonElement | null => el.querySelector('[data-testid="ai-approve"]');
    return { fixture, el, approve, approvals };
  }

  it('gives each citation chip an accessible name and opens its source', () => {
    const { fixture, el } = setup(draft());
    const chip = el.querySelector<HTMLButtonElement>('[data-testid="ai-cite"]');
    expect(chip?.getAttribute('aria-label')).toBe('Source 1: Refund policy');
    chip?.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="ai-source"]')?.textContent).toContain('5 business days');
  });

  it('blocks one-click approval until every unsupported sentence is acknowledged', () => {
    const { fixture, el, approve, approvals } = setup(draft());
    expect(approve()?.disabled).toBeTrue();
    const items = el.querySelectorAll<HTMLInputElement>('[data-testid="ai-review-item"]');
    expect(items.length).toBe(1);
    items[0]?.click();
    fixture.detectChanges();
    expect(approve()?.disabled).toBeFalse();
    approve()?.click();
    // Client-detected items are not server issues: no indexes are sent for them.
    expect(approvals[0]?.acknowledgedIssues).toEqual([]);
  });

  it('merges server issues with client findings and never drops the unexpected link (M1)', () => {
    const d = {
      ...draft({ flags: ['unexpected_link'] }),
      issues: [
        { index: 3, text: 'We will refund shipping too.', reasons: ['unsupported_commitment'] },
      ],
      needsReview: true,
    } as unknown as AiDraft;
    const { fixture, el, approve, approvals } = setup(d);
    const items = el.querySelectorAll<HTMLInputElement>('[data-testid="ai-review-item"]');
    // Held-back issue + the body's unsourced sentence + the unexpected link.
    expect(items.length).toBe(3);
    for (const item of Array.from(items)) item.click();
    fixture.detectChanges();
    approve()?.click();
    expect(approvals[0]?.acknowledgedIssues).toEqual([3]);
  });

  it('a trivial edit does not count as review; removing the flagged sentence resolves it (H2)', () => {
    const { fixture, el, approve } = setup(draft());
    el.querySelector<HTMLButtonElement>('[data-testid="ai-edit"]')?.click();
    fixture.detectChanges();
    const editor = el.querySelector<HTMLTextAreaElement>('[data-testid="ai-draft-editor"]');
    if (!editor) throw new Error('no editor');
    editor.value = `${editor.value}!`;
    editor.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(approve()?.disabled).toBeTrue();
    editor.value = 'Refunds take 5 business days.';
    editor.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(approve()?.disabled).toBeFalse();
  });

  it('out of date: Regenerate is primary; sending anyway needs a separate confirmation (M2)', () => {
    const stale = setup(draft({ body: 'Refunds take 5 business days.[1]' }), {
      stale: true,
      newMessages: ['Actually I found the invoice, never mind.'],
    });
    expect(stale.el.querySelector('[data-testid="ai-stale-message"]')?.textContent).toContain(
      'never mind',
    );
    expect(stale.approve()).toBeNull();
    stale.el.querySelector<HTMLButtonElement>('[data-testid="ai-stale-anyway"]')?.click();
    stale.fixture.detectChanges();
    stale.el.querySelector<HTMLButtonElement>('[data-testid="ai-stale-send"]')?.click();
    expect(stale.approvals[0]?.acknowledgeStale).toBeTrue();
  });

  it('a refetch of the same draft keeps the ticks and the stale confirmation; a new draft resets', () => {
    const d = draft();
    const { fixture, el } = setup(d, { stale: true });
    const anyway = (): HTMLButtonElement | null =>
      el.querySelector('[data-testid="ai-stale-anyway"]');
    expect(anyway()?.disabled).toBeTrue();
    el.querySelector<HTMLInputElement>('[data-testid="ai-review-item"]')?.click();
    fixture.detectChanges();
    anyway()?.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="ai-stale-send"]')).not.toBeNull();

    // The panel reloads after the 409: same draft, new object. The confirmation (shown only
    // while the review is complete) stays open.
    fixture.componentRef.setInput('draft', { ...d });
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="ai-stale-send"]')).not.toBeNull();

    // A regenerated draft is another review.
    fixture.componentRef.setInput('draft', { ...d, id: 'cccccccccccccccccccccccc' });
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="ai-stale-send"]')).toBeNull();
    expect(anyway()?.disabled).toBeTrue();
  });

  it('never offers sending a draft without a confident answer', () => {
    const none = setup(
      draft({ body: '', noConfidentAnswer: true, flags: ['no_confident_answer'] }),
    );
    expect(none.el.querySelector('[data-testid="ai-no-answer"]')).not.toBeNull();
    expect(none.approve()).toBeNull();
  });

  it('blocks sending when every answering sentence was held back', () => {
    const { el, approve } = setup(
      draft({
        body: 'Hi Meera,\n\nLet us know if you need anything else.',
        flags: ['unverified_policy'],
        issues: [
          {
            index: 1,
            text: 'We refund duplicate charges within 5 business days.',
            reasons: ['unverified_policy_claim'],
          },
        ],
        citations: [
          {
            n: 1,
            chunkId: 'c1',
            documentId: 'd1',
            title: 'Billing policy',
            anchor: null,
            snippet: 'Duplicate charges are refunded.',
            similarity: 0.8,
            verified: false,
          },
        ],
      }),
      { canVerify: true },
    );
    for (const box of Array.from(
      el.querySelectorAll<HTMLInputElement>('[data-testid="ai-review-item"]'),
    )) {
      box.click();
    }
    expect(el.querySelector('[data-testid="ai-gutted"]')?.textContent).toContain(
      'cannot be sent as it is',
    );
    expect(approve()?.disabled).toBeTrue();
    const hint = el.querySelector('[data-testid="ai-unverified-sources"]');
    expect(hint?.textContent).toContain('Only verified articles can back policy statements');
    expect(
      el.querySelector('[data-testid="ai-unverified-source"]')?.getAttribute('href'),
    ).toContain('/knowledge/d1');
    expect(hint?.textContent).toContain('Mark as verified policy');
  });

  it('explains that ticking a held-back sentence leaves it out', () => {
    const { el } = setup(
      draft({
        issues: [{ index: 1, text: 'We also refund shipping.', reasons: ['uncited'] }],
      }),
    );
    expect(el.querySelector('[data-testid="ai-review-note"]')?.textContent).toContain(
      'it does not add it back',
    );
    expect(el.querySelector('[data-testid="ai-unverified-sources"]')).toBeNull();
  });
});
