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
    // Client-derived items (no server issues) are not sent as indexes.
    expect(approvals[0]?.acknowledgedIssues).toEqual([]);
  });

  it('asks for each held-back sentence by index and sends the acknowledgements', () => {
    const d = {
      ...draft({ body: 'Refunds take 5 business days.[1]' }),
      issues: [
        { index: 3, text: 'We will refund shipping too.', reasons: ['unsupported_commitment'] },
      ],
      needsReview: true,
    } as unknown as AiDraft;
    const { fixture, el, approve, approvals } = setup(d);
    expect(el.querySelector('[data-testid="ai-review"]')?.textContent).toContain(
      'promises something the sources do not',
    );
    expect(approve()?.disabled).toBeTrue();
    el.querySelector<HTMLInputElement>('[data-testid="ai-review-item"]')?.click();
    fixture.detectChanges();
    approve()?.click();
    expect(approvals[0]?.acknowledgedIssues).toEqual([3]);
  });

  it('never offers sending a stale draft or one without a confident answer', () => {
    const stale = setup(draft({ body: 'Refunds take 5 business days.[1]' }), { stale: true });
    expect(stale.el.querySelector('[data-testid="ai-stale"]')).not.toBeNull();
    // Out of date: the person may still choose to send it, explicitly.
    expect(stale.approve()?.textContent).toContain('Send anyway');
    TestBed.resetTestingModule();
    const none = setup(
      draft({ body: '', noConfidentAnswer: true, flags: ['no_confident_answer'] }),
    );
    expect(none.el.querySelector('[data-testid="ai-no-answer"]')).not.toBeNull();
    expect(none.approve()).toBeNull();
  });
});
