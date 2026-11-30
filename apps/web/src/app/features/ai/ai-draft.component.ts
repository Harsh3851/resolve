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
  /** Issue indexes the approver acknowledged one by one (the API's `acknowledgedIssues`). */
  readonly acknowledgedIssues: readonly number[];
  /** Send although the conversation moved on since the draft was written. */
  readonly acknowledgeStale: boolean;
}

/** A sentence the approver must check: held back by the server, or unsupported in the body. */
export interface ReviewItem {
  readonly index: number;
  readonly text: string;
  readonly reasons: readonly string[];
  /** Held back from the reply (server issue) rather than present in it. */
  readonly heldBack: boolean;
}

const REASON_LABELS: Record<string, string> = {
  uncited: 'no source',
  unsupported_citation: 'source does not support it',
  unsupported_commitment: 'promises something the sources do not',
  credential_request: 'asks for credentials',
  unexpected_link: 'unexpected link',
};

interface ServerIssues {
  issues?: readonly { index: number; text: string; reasons: readonly string[] }[];
  needsReview?: boolean;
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
  /** The API refused the draft because the ticket changed since it was written. */
  readonly stale = input(false);
  readonly regenerate = output();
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
  /** Indexes (in `review()`) of the items the approver acknowledged. */
  protected readonly acks = signal<ReadonlySet<number>>(new Set());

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

  /**
   * What a person must check before approving (Phase 5 review): the sentences the server held
   * back (`issues`, each acknowledged by index), or, on APIs without them, the body's sentences
   * without a source; plus an unexpected link and a suspected injection. Editing also counts.
   */
  protected readonly review = computed<readonly ReviewItem[]>(() => {
    const server = (this.draft() as ServerIssues).issues;
    if (server?.length) {
      return server.map((i) => ({
        index: i.index,
        text: i.text,
        reasons: i.reasons,
        heldBack: true,
      }));
    }
    const items: ReviewItem[] = [];
    for (const p of this.paragraphs()) {
      for (const s of p.sentences) {
        if (!s.cited && !s.trivial) {
          const text = stripCitationMarkers(
            s.parts.map((x) => (x.kind === 'text' ? x.text : '')).join(''),
          );
          items.push({ index: items.length, text, reasons: ['uncited'], heldBack: false });
        }
      }
    }
    if (this.flags().has('unexpected_link')) {
      items.push({
        index: items.length,
        text: 'The reply contains a link that is not in the sources or the ticket.',
        reasons: ['unexpected_link'],
        heldBack: false,
      });
    }
    return items;
  });
  protected readonly serverIssues = computed(() => !!(this.draft() as ServerIssues).issues?.length);
  protected readonly injectionAck = signal(false);
  protected readonly reviewed = computed(
    () =>
      this.edited() ||
      (this.review().every((item) => this.acks().has(item.index)) &&
        (!this.flags().has('injection_suspected') || this.injectionAck())),
  );
  protected readonly edited = computed(
    () => this.editing() && this.editText().trim() !== this.plain(),
  );
  protected readonly canSend = computed(
    () =>
      this.canApprove() &&
      this.proposed() &&
      !this.draft().noConfidentAnswer &&
      this.reviewed() &&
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
      this.acks.set(new Set());
      this.injectionAck.set(false);
    });
  }

  protected readonly reasonLabel = (r: string): string => REASON_LABELS[r] ?? r;

  protected setAck(index: number, checked: boolean): void {
    this.acks.update((s) => {
      const next = new Set(s);
      if (checked) next.add(index);
      else next.delete(index);
      return next;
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
      acknowledgedIssues:
        this.edited() || !this.serverIssues() ? [] : this.review().map((i) => i.index),
      acknowledgeStale: this.stale(),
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
