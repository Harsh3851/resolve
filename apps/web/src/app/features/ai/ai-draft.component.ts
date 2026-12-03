import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { type AiDraft } from '@resolve/shared';
import { formatDateTime } from '../../core/format/date';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { AiReviewComponent, reviewComplete } from './ai-review.component';
import {
  type AiCitation,
  hasSourcedSentence,
  parseDraft,
  stripCitationMarkers,
} from './data/draft-text';
import { band, reviewItems, unverifiedPolicySources } from './data/review';

export interface DraftApproval {
  /** Edited text, or undefined to send the proposal as it is. */
  readonly text?: string;
  readonly confirmUnverifiedSender: boolean;
  /** Server issue indexes the approver acknowledged (`acknowledgedIssues`). */
  readonly acknowledgedIssues: readonly number[];
  /** Send although the conversation moved on since the draft was written. */
  readonly acknowledgeStale: boolean;
}

const OUTCOME_LABELS: Record<NonNullable<AiDraft['outcome']>, string> = {
  accepted: 'Sent as proposed',
  edited: 'Sent after editing',
  rejected: 'Discarded',
  superseded: 'Replaced by a newer draft',
};

/**
 * A cited AI draft: sentences with [n] chips that open their source, a review checklist that
 * must be completed before anything is sent (from here or from the composer), flags explained,
 * and the decision: approve and send, edit, insert into the composer, discard with a reason,
 * regenerate. Out-of-date drafts show what the customer wrote since and need an explicit
 * confirmation to send anyway (Phase 5 web review H1, H2, M1, M2, M4).
 */
@Component({
  selector: 'rs-ai-draft',
  imports: [
    RouterLink,
    AiReviewComponent,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    IconComponent,
  ],
  templateUrl: './ai-draft.component.html',
  styleUrl: './ai-draft.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiDraftComponent {
  readonly draft = input.required<AiDraft>();
  readonly canApprove = input(false);
  /** Owners and admins can mark articles as verified policy (`ai.configure`). */
  readonly canVerify = input(false);
  readonly unverifiedSender = input(false);
  readonly busy = input(false);
  /** The API refused the draft because the conversation moved on. */
  readonly stale = input(false);
  /** Customer messages written after the draft (shown before any "send anyway"). */
  readonly newMessages = input<readonly string[]>([]);
  readonly approve = output<DraftApproval>();
  readonly reject = output<string>();
  readonly insert = output<string>();
  readonly regenerate = output();

  private readonly editor = viewChild<ElementRef<HTMLTextAreaElement>>('editor');
  protected readonly formatDateTime = formatDateTime;
  protected readonly outcomeLabels = OUTCOME_LABELS;
  protected readonly band = band;

  protected readonly editing = signal(false);
  protected readonly editText = signal('');
  protected readonly rejecting = signal(false);
  protected readonly rejectReason = signal('');
  protected readonly openSource = signal<number | null>(null);
  protected readonly acks = signal<ReadonlySet<string>>(new Set());
  protected readonly injectionAck = signal(false);
  protected readonly confirmed = signal(false);
  protected readonly confirmStale = signal(false);

  protected readonly paragraphs = computed(() =>
    parseDraft(this.draft().body, this.draft().citations),
  );
  protected readonly plain = computed(() => stripCitationMarkers(this.draft().body));
  protected readonly proposed = computed(() => this.draft().status === 'proposed');
  protected readonly flags = computed(() => new Set(this.draft().flags));
  protected readonly items = computed(() => reviewItems(this.draft()));
  protected readonly injection = computed(() => this.flags().has('injection_suspected'));
  protected readonly needsConfirm = computed(
    () => this.unverifiedSender() || this.flags().has('unverified_sender'),
  );
  protected readonly source = computed<AiCitation | null>(
    () => this.draft().citations.find((c) => c.n === this.openSource()) ?? null,
  );
  /** The text that would go out when edited; null when sending the proposal as it is. */
  protected readonly sendText = computed(() => (this.editing() ? this.editText().trim() : null));
  protected readonly edited = computed(
    () => this.sendText() !== null && this.sendText() !== this.plain(),
  );
  protected readonly reviewed = computed(() =>
    reviewComplete({
      items: this.items(),
      text: this.sendText(),
      acks: this.acks(),
      injection: this.injection(),
      injectionAck: this.injectionAck(),
      unverified: this.needsConfirm(),
      confirmed: this.confirmed(),
    }),
  );
  /**
   * Every answering sentence was held back: the proposal as it is would send only a greeting
   * and a sign-off. Sending it unedited is blocked; the agent edits it or writes their own.
   */
  protected readonly gutted = computed(
    () =>
      !this.editing() &&
      !this.draft().noConfidentAnswer &&
      this.items().some((i) => i.heldBack) &&
      !hasSourcedSentence(this.paragraphs()),
  );
  /** Sources that kept policy sentences out because they are not verified for AI. */
  protected readonly unverifiedSources = computed(() => unverifiedPolicySources(this.draft()));
  protected readonly canSend = computed(
    () =>
      this.canApprove() &&
      this.proposed() &&
      !this.draft().noConfidentAnswer &&
      !this.gutted() &&
      this.reviewed() &&
      (!this.editing() || (this.sendText() ?? '').length > 0),
  );

  /**
   * What makes a draft "new" for the review: another draft, or this one in another state. Its
   * text, issues and flags never change under the same id, so a refetch of the same draft (a
   * live event, the reload after a 409) keeps the reviewer's ticks and edit.
   */
  private readonly draftKey = computed(() => `${this.draft().id}:${this.draft().status}`);

  constructor() {
    // A new draft (regenerated, or the same one sent, rejected or back to proposed) starts fresh.
    effect(() => {
      this.draftKey();
      untracked(() => {
        if (!this.draft().id) return;
        this.editing.set(false);
        this.rejecting.set(false);
        this.openSource.set(null);
        this.resetChecks();
      });
    });
    // Out of date: earlier ticks no longer count (the situation changed).
    effect(() => {
      if (this.stale()) {
        untracked(() => {
          this.resetChecks();
        });
      }
    });
  }

  private resetChecks(): void {
    this.acks.set(new Set());
    this.injectionAck.set(false);
    this.confirmed.set(false);
    this.confirmStale.set(false);
  }

  protected toggleSource(n: number): void {
    this.openSource.set(this.openSource() === n ? null : n);
  }

  protected startEdit(): void {
    this.editText.set(this.plain());
    this.editing.set(true);
    setTimeout(() => this.editor()?.nativeElement.focus());
  }

  protected send(acknowledgeStale = false): void {
    if (!this.canSend() || (this.stale() && !acknowledgeStale)) return;
    const acknowledged = this.items()
      .filter((i) => i.issueIndex !== null && this.acks().has(i.key))
      .map((i) => i.issueIndex ?? -1);
    this.approve.emit({
      ...(this.edited() ? { text: this.sendText() ?? '' } : {}),
      confirmUnverifiedSender: this.needsConfirm() && this.confirmed(),
      acknowledgedIssues: acknowledged,
      acknowledgeStale,
    });
    this.confirmStale.set(false);
  }

  protected submitReject(event: Event): void {
    event.preventDefault();
    const reason = this.rejectReason().trim();
    if (!reason) return;
    this.reject.emit(reason.slice(0, 500));
    this.rejecting.set(false);
    this.rejectReason.set('');
  }

  protected citeLabel(n: number, c: AiCitation | null): string {
    if (!c) return `Source ${n} is missing`;
    return `Source ${n}: ${c.title}${c.verified ? ' (verified policy)' : ''}`;
  }
}
