import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  signal,
  viewChild,
} from '@angular/core';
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

const MAX_LENGTH = 50_000;

/**
 * Reply and internal-note composer. Replies are queued by the API (the thread shows
 * Queued -> Sent or Not delivered with a retry); a request that fails keeps the draft and
 * offers to send again. Ctrl/Cmd+Enter sends.
 */
@Component({
  selector: 'rs-reply-composer',
  imports: [ButtonDirective, CalloutComponent, IconComponent, KbdComponent],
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
      <label class="label" for="composer-text">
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
          [disabled]="!canSend()"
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

  private readonly box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  protected readonly maxLength = MAX_LENGTH;
  protected readonly mode = signal<ComposerMode>('reply');
  protected readonly text = signal('');
  protected readonly status = signal<ReplyStatus>('pending');
  protected readonly sending = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly canSend = computed(
    () => this.text().trim().length > 0 && !this.sending() && this.allowed(this.mode()),
  );

  constructor() {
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

  protected onInput(value: string): void {
    this.text.set(value);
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
    try {
      const failure = await this.send()({
        mode: this.mode(),
        text: this.text(),
        status: this.status(),
      });
      if (failure) {
        this.error.set(failure);
      } else {
        this.text.set('');
        this.status.set('pending');
      }
    } finally {
      this.sending.set(false);
    }
  }
}
