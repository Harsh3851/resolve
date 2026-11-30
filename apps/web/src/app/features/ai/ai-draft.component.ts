import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { type AiDraft } from '@resolve/shared';
import { formatDateTime } from '../../core/format/date';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { type AiCitation, parseDraft, stripCitationMarkers, uncitedCount } from './data/draft-text';

export interface DraftApproval {
  /** Edited text, or undefined to send the proposal as it is. */
  readonly text?: string;
  readonly confirmUnverifiedSender: boolean;
}

const OUTCOME_LABELS: Record<NonNullable<AiDraft['outcome']>, string> = {
  accepted: 'Sent as proposed',
  edited: 'Sent after editing',
  rejected: 'Discarded',
  superseded: 'Replaced by a newer draft',
};

/**
 * A cited AI draft: sentences with [n] chips that open their source, unsupported sentences
 * marked, flags explained, and the human decision (approve and send, edit, insert into the
 * composer, discard with a reason, regenerate). Nothing is sent without a person approving.
 */
@Component({
  selector: 'rs-ai-draft',
  imports: [RouterLink, BadgeComponent, ButtonDirective, CalloutComponent, IconComponent],
  templateUrl: './ai-draft.component.html',
  styleUrl: './ai-draft.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiDraftComponent {
  readonly draft = input.required<AiDraft>();
  readonly canApprove = input(false);
  readonly unverifiedSender = input(false);
  readonly busy = input(false);
  readonly approve = output<DraftApproval>();
  readonly reject = output<string>();
  readonly insert = output<string>();

  private readonly editor = viewChild<ElementRef<HTMLTextAreaElement>>('editor');
  protected readonly formatDateTime = formatDateTime;
  protected readonly outcomeLabels = OUTCOME_LABELS;

  protected readonly editing = signal(false);
  protected readonly editText = signal('');
  protected readonly rejecting = signal(false);
  protected readonly rejectReason = signal('');
  protected readonly confirmed = signal(false);
  protected readonly openSource = signal<number | null>(null);

  protected readonly paragraphs = computed(() =>
    parseDraft(this.draft().body, this.draft().citations),
  );
  protected readonly uncited = computed(() => uncitedCount(this.paragraphs()));
  protected readonly plain = computed(() => stripCitationMarkers(this.draft().body));
  protected readonly proposed = computed(() => this.draft().status === 'proposed');
  protected readonly flags = computed(() => new Set(this.draft().flags));
  protected readonly needsConfirm = computed(
    () => this.unverifiedSender() || this.flags().has('unverified_sender'),
  );
  /** Sources the body actually cites, in number order (the others were only offered). */
  protected readonly usedSources = computed(() => {
    const used = new Set(
      this.paragraphs().flatMap((p) =>
        p.sentences.flatMap((s) =>
          s.parts.flatMap((part) => (part.kind === 'cite' ? [part.n] : [])),
        ),
      ),
    );
    return this.draft().citations.filter((c) => used.has(c.n));
  });
  protected readonly source = computed<AiCitation | null>(
    () => this.draft().citations.find((c) => c.n === this.openSource()) ?? null,
  );
  protected readonly edited = computed(
    () => this.editing() && this.editText().trim() !== this.plain(),
  );
  protected readonly canSend = computed(
    () =>
      this.canApprove() &&
      this.proposed() &&
      !this.draft().noConfidentAnswer &&
      (!this.needsConfirm() || this.confirmed()) &&
      (!this.editing() || this.editText().trim().length > 0),
  );

  constructor() {
    // A new draft (regenerated or live update) starts fresh.
    effect(() => {
      const id = this.draft().id;
      if (!id) return;
      this.editing.set(false);
      this.rejecting.set(false);
      this.confirmed.set(false);
      this.openSource.set(null);
    });
  }

  protected toggleSource(n: number): void {
    this.openSource.set(this.openSource() === n ? null : n);
  }

  protected startEdit(): void {
    this.editText.set(this.plain());
    this.editing.set(true);
    setTimeout(() => this.editor()?.nativeElement.focus());
  }

  protected send(): void {
    if (!this.canSend()) return;
    this.approve.emit({
      ...(this.edited() ? { text: this.editText().trim() } : {}),
      confirmUnverifiedSender: this.needsConfirm() && this.confirmed(),
    });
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
    return c ? `Source ${n}: ${c.title}` : `Source ${n} is missing`;
  }
}
