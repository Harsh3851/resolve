import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  untracked,
  signal,
  viewChild,
} from '@angular/core';
import { DRAFT_PREFIX } from '../../core/storage/composer-drafts';
import { type AiDraft } from '@resolve/shared';
import { AiReviewComponent, reviewComplete } from '../ai/ai-review.component';
import { type DraftApproval } from '../ai/ai-draft.component';
import { stripCitationMarkers } from '../ai/data/draft-text';
import { reviewItems } from '../ai/data/review';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { KbdComponent } from '../../ui/kbd/kbd.component';

export type ComposerMode = 'reply' | 'note';
export type ReplyStatus = 'open' | 'pending' | 'resolved';

export interface ComposerDraft {
  readonly mode: ComposerMode;
  readonly text: string;
  readonly status: ReplyStatus;
}

/** Resolves null on success, or the message to show (the draft is kept for another try). */
export type ComposerSend = (draft: ComposerDraft) => Promise<string | null>;

/**
 * AI text inserted from a draft (Phase 5 web review H1): it keeps its draft, so the composer
 * shows the same checklist and sends through the AI approval (outcome recorded).
 */
export interface AiComposerContext {
  readonly draft: AiDraft;
  readonly text: string;
  readonly unverified: boolean;
  readonly approve: (approval: DraftApproval) => Promise<string | null>;
}

const MAX_LENGTH = 50_000;

function draftStorage(): Storage | null {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

function readDraft(key: string | null, mode: ComposerMode): string {
  if (!key) return '';
  try {
    return draftStorage()?.getItem(`${DRAFT_PREFIX}${key}.${mode}`) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(key: string | null, mode: ComposerMode, value: string): void {
  if (!key) return;
  try {
    const storage = draftStorage();
    if (value) storage?.setItem(`${DRAFT_PREFIX}${key}.${mode}`, value);
    else storage?.removeItem(`${DRAFT_PREFIX}${key}.${mode}`);
  } catch {
    // Storage full or blocked: the draft lives in memory for this page only.
  }
}

/**
 * Reply and internal-note composer. Replies are queued by the API (the thread shows
 * Queued -> Sent or Not delivered with a retry); a request that fails keeps the draft and
 * offers to send again. Ctrl/Cmd+Enter sends.
 */
@Component({
  selector: 'rs-reply-composer',
  imports: [AiReviewComponent, ButtonDirective, CalloutComponent, IconComponent, KbdComponent],
  template: `
    <form
      class="composer"
      [attr.data-mode]="mode()"
      (submit)="submit($event)"
      data-testid="composer"
    >
      <div class="modes" role="group" aria-label="Message type">
        @if (canReply()) {
          <button
            type="button"
            [attr.aria-pressed]="mode() === 'reply'"
            (click)="setMode('reply')"
            data-testid="mode-reply"
          >
            <rs-icon name="reply" [size]="14" /> Reply
          </button>
        }
        @if (canNote()) {
          <button
            type="button"
            [attr.aria-pressed]="mode() === 'note'"
            (click)="setMode('note')"
            data-testid="mode-note"
          >
            <rs-icon name="pencil" [size]="14" /> Internal note
          </button>
        }
      </div>
      @if (pendingInsert(); as pending) {
        <div
          class="insert-choice"
          role="group"
          aria-label="Insert the AI draft"
          data-testid="composer-insert-choice"
        >
          <span>You already wrote something. Insert the AI draft how?</span>
          <button type="button" rsButton size="sm" (click)="applyInsert(pending, 'append')">
            Append below
          </button>
          <button
            type="button"
            rsButton
            size="sm"
            variant="ghost"
            (click)="applyInsert(pending, 'replace')"
          >
            Replace my text
          </button>
          <button
            type="button"
            rsButton
            size="sm"
            variant="ghost"
            (click)="pendingInsert.set(null)"
          >
            Cancel
          </button>
        </div>
      }
      @if (mode() === 'reply' && ai()) {
        <p class="ai-note" data-testid="composer-ai">
          <rs-icon name="sparkles" [size]="14" /> Contains an AI draft: it is sent through the AI
          review and recorded as accepted or edited.
          <button type="button" rsButton size="sm" variant="link" (click)="removeAi()">
            Remove it
          </button>
        </p>
        <rs-ai-review
          fieldsetId="composer-ai-review"
          [items]="aiItems()"
          [text]="text()"
          [injection]="aiInjection()"
          [unverified]="aiUnverified()"
          [(acks)]="aiAcks"
          [(injectionAck)]="aiInjectionAck"
          [(confirmed)]="aiConfirmed"
        />
      }
      <label class="label" for="composer-text" data-testid="composer-label">
        @if (mode() === 'reply') {
          Reply to {{ recipient() }}
        } @else {
          Internal note <span class="muted">(only your team sees this; never emailed)</span>
        }
      </label>
      <textarea
        #box
        id="composer-text"
        class="rs-input"
        rows="5"
        [attr.maxlength]="maxLength"
        [value]="text()"
        [placeholder]="mode() === 'reply' ? 'Write your reply…' : 'Add context for your team…'"
        [attr.aria-invalid]="!!error()"
        [attr.aria-describedby]="error() ? 'composer-error' : null"
        (input)="onInput($any($event.target).value)"
        (keydown)="onKeydown($event)"
        data-testid="composer-text"
      ></textarea>
      @if (error(); as message) {
        <rs-callout tone="danger" [live]="true" id="composer-error" data-testid="composer-error">
          {{ message }}
        </rs-callout>
      }
      <div class="actions">
        @if (mode() === 'reply') {
          <label class="status">
            <span>Then set status to</span>
            <select
              data-local-state
              class="rs-input rs-input--sm"
              [value]="status()"
              (change)="status.set($any($event.target).value)"
              data-testid="reply-status"
            >
              <option value="pending">Pending (waiting on customer)</option>
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
            </select>
          </label>
        }
        <span class="spacer"></span>
        <span class="hint" aria-hidden="true"><rs-kbd keys="Mod+Enter" [subtle]="true" /></span>
        <button
          type="submit"
          rsButton
          variant="primary"
          [loading]="sending()"
          [disabled]="!sending() && !canSend()"
          data-testid="composer-send"
        >
          {{ error() ? 'Try again' : mode() === 'reply' ? 'Send reply' : 'Add note' }}
        </button>
      </div>
    </form>
  `,
  styleUrl: './reply-composer.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReplyComposerComponent {
  readonly canReply = input(true);
  readonly canNote = input(true);
  readonly recipient = input('the customer');
  readonly send = input.required<ComposerSend>();
  /**
   * Scope for drafts (workspace + ticket). Drafts are kept per ticket and per mode in
   * sessionStorage, so leaving the page or a reload does not lose them, and note text can
   * never become reply text by switching modes (review M4). Never holds tokens.
   */
  readonly draftKey = input<string | null>(null);
  /** Fires while the person types a reply (the page throttles it into typing signals). */
  readonly typing = output();

  private readonly box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  protected readonly maxLength = MAX_LENGTH;
  protected readonly mode = signal<ComposerMode>('reply');
  private readonly drafts = signal<Record<ComposerMode, string>>({ reply: '', note: '' });
  protected readonly text = computed(() => this.drafts()[this.mode()]);
  protected readonly status = signal<ReplyStatus>('pending');
  protected readonly sending = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly ai = signal<AiComposerContext | null>(null);
  protected readonly pendingInsert = signal<AiComposerContext | null>(null);
  protected readonly aiAcks = signal<ReadonlySet<string>>(new Set());
  protected readonly aiInjectionAck = signal(false);
  protected readonly aiConfirmed = signal(false);
  protected readonly aiItems = computed(() => {
    const ctx = this.ai();
    return ctx ? reviewItems(ctx.draft) : [];
  });
  protected readonly aiInjection = computed(
    () => this.ai()?.draft.flags.includes('injection_suspected') ?? false,
  );
  protected readonly aiUnverified = computed(() => {
    const ctx = this.ai();
    return !!ctx && (ctx.unverified || ctx.draft.flags.includes('unverified_sender'));
  });
  /** Inserted AI text needs the same checklist as the draft card before Send (H1, H2). */
  protected readonly aiReady = computed(
    () =>
      !this.ai() ||
      reviewComplete({
        items: this.aiItems(),
        text: this.text(),
        acks: this.aiAcks(),
        injection: this.aiInjection(),
        injectionAck: this.aiInjectionAck(),
        unverified: this.aiUnverified(),
        confirmed: this.aiConfirmed(),
      }),
  );

  protected readonly canSend = computed(
    () =>
      this.text().trim().length > 0 &&
      !this.sending() &&
      this.allowed(this.mode()) &&
      (this.mode() !== 'reply' || this.aiReady()),
  );

  constructor() {
    effect(() => {
      const key = this.draftKey();
      untracked(() => {
        this.drafts.set({ reply: readDraft(key, 'reply'), note: readDraft(key, 'note') });
        this.error.set(null);
      });
    });
    // A role that cannot reply starts in (and stays in) note mode.
    effect(() => {
      if (!this.canReply() && this.mode() === 'reply') this.mode.set('note');
    });
  }

  private allowed(mode: ComposerMode): boolean {
    return mode === 'reply' ? this.canReply() : this.canNote();
  }

  protected setMode(mode: ComposerMode): void {
    this.mode.set(mode);
    this.error.set(null);
    this.box()?.nativeElement.focus();
  }

  /** Lets the page start a note (or reply) from elsewhere, e.g. a shortcut. */
  focus(mode?: ComposerMode): void {
    if (mode && this.allowed(mode)) this.mode.set(mode);
    this.box()?.nativeElement.focus();
  }

  /**
   * Inserts AI text with its draft. Existing typed text is never overwritten silently: the
   * person chooses to replace or append (review H1).
   */
  insertAi(ctx: AiComposerContext): void {
    if (!this.canReply()) return;
    const current = this.drafts().reply.trim();
    if (current && current !== ctx.text.trim()) {
      this.mode.set('reply');
      this.pendingInsert.set(ctx);
      return;
    }
    this.applyInsert(ctx, 'replace');
  }

  protected applyInsert(ctx: AiComposerContext, how: 'replace' | 'append'): void {
    const current = this.drafts().reply.trim();
    this.pendingInsert.set(null);
    this.mode.set('reply');
    this.ai.set(ctx);
    this.aiAcks.set(new Set());
    this.aiInjectionAck.set(false);
    this.aiConfirmed.set(false);
    this.setDraft('reply', how === 'append' && current ? `${current}\n\n${ctx.text}` : ctx.text);
    this.error.set(null);
    setTimeout(() => this.box()?.nativeElement.focus());
  }

  /** Drops the inserted AI text (a plain reply never carries unreviewed AI text). */
  protected removeAi(): void {
    this.ai.set(null);
    this.setDraft('reply', '');
  }

  protected onInput(value: string): void {
    this.setDraft(this.mode(), value);
    if (this.mode() === 'reply' && value.trim()) this.typing.emit();
  }

  private setDraft(mode: ComposerMode, value: string): void {
    this.drafts.update((d) => ({ ...d, [mode]: value }));
    // Inserted AI text is not persisted: after a reload it must come back through the panel.
    if (!(mode === 'reply' && this.ai())) writeDraft(this.draftKey(), mode, value);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void this.submit();
    }
  }

  protected async submit(event?: Event): Promise<void> {
    event?.preventDefault();
    if (!this.allowed(this.mode()) && this.canNote()) this.mode.set('note');
    if (!this.canSend()) return;
    this.sending.set(true);
    this.error.set(null);
    const mode = this.mode();
    const ctx = mode === 'reply' ? this.ai() : null;
    try {
      const failure = ctx
        ? await ctx.approve({
            ...(this.text().trim() !== stripCitationMarkers(ctx.text)
              ? { text: this.text().trim() }
              : {}),
            confirmUnverifiedSender: this.aiUnverified() && this.aiConfirmed(),
            acknowledgedIssues: this.aiItems()
              .filter((i) => i.issueIndex !== null && this.aiAcks().has(i.key))
              .map((i) => i.issueIndex ?? -1),
            acknowledgeStale: false,
          })
        : await this.send()({ mode, text: this.text(), status: this.status() });
      if (failure) {
        this.error.set(failure);
      } else {
        if (ctx) this.ai.set(null);
        this.setDraft(mode, '');
        this.status.set('pending');
      }
    } finally {
      this.sending.set(false);
    }
  }
}
