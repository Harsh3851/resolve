import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  SecurityContext,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { RouterLink } from '@angular/router';
import {
  AI_ANSWERS_DEFAULT_ASSISTANT_NAME,
  displayMessageText,
  type Message,
} from '@resolve/shared';
import { formatDateTime, formatRelative } from '../../core/format/date';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { blockRemoteImages, hardenLinks } from './data/message-html';
import { MessageAttachmentsComponent } from './message-attachments.component';

/**
 * One thread entry. Inbound mail, replies and internal notes look different (side, colour,
 * label) and say so in text for screen readers. Mail HTML goes through Angular's sanitizer
 * plus image blocking; plain text keeps its line breaks.
 */
@Component({
  selector: 'rs-thread-message',
  imports: [
    AvatarComponent,
    BadgeComponent,
    ButtonDirective,
    IconComponent,
    MessageAttachmentsComponent,
    RouterLink,
  ],
  template: `
    @let m = message();
    @if (eventLine()) {
      <!-- A fixed line written by code in an AI-first chat (handover, resolved, ...). -->
      <p class="event" [attr.data-kind]="m.chat?.kind" data-testid="thread-event">
        <span class="rs-visually-hidden">Chat event: </span>
        <span class="event-text">{{ m.text }}</span>
        <time class="time" [attr.datetime]="m.createdAt" [attr.title]="formatDateTime(m.createdAt)">
          {{ formatRelative(m.createdAt, now()) }}
        </time>
      </p>
    } @else {
      <article
        class="msg"
        [attr.data-direction]="m.direction"
        [attr.aria-label]="label()"
        data-testid="thread-message"
      >
        <header class="head">
          <rs-avatar [name]="displayName()" [size]="28" />
          <span class="who">
            <span class="name">{{ displayName() }}</span>
            <span class="kind">{{ kindLabel() }}</span>
          </span>
          @if (aiAnswer()) {
            <rs-badge tone="accent" icon="sparkles" size="sm" data-testid="ai-answer-chip"
              >AI</rs-badge
            >
          }
          @if (warning(); as warn) {
            <rs-badge tone="danger" icon="triangle-alert" size="sm">{{ warn }}</rs-badge>
          }
          @if (unverified()) {
            <rs-badge tone="warning" icon="triangle-alert" size="sm">Unverified sender</rs-badge>
          }
          <time
            class="time"
            [attr.datetime]="m.createdAt"
            [attr.title]="formatDateTime(m.createdAt)"
          >
            {{ formatRelative(m.createdAt, now()) }}
          </time>
        </header>
        @if (safeHtml(); as html) {
          <div #body class="body mail-html" tabindex="0" [innerHTML]="html"></div>
        } @else if (bodyText()) {
          <div class="body text" data-testid="message-text">{{ bodyText() }}</div>
        }
        @if (aiAnswer() && m.chat?.citations?.length) {
          <div class="sources">
            <span class="muted">Articles shown to the customer:</span>
            <ul role="list">
              @for (c of m.chat?.citations ?? []; track c.documentId) {
                <li>
                  <rs-icon name="book-open" [size]="14" />
                  <a [routerLink]="['/knowledge', c.documentId]">{{ c.title }}</a>
                </li>
              }
            </ul>
          </div>
        }
        @if (m.attachments.length || m.attachmentsOmitted) {
          <rs-message-attachments
            [ticketId]="m.ticketId"
            [messageId]="m.id"
            [attachments]="m.attachments"
            [omitted]="m.attachmentsOmitted"
          />
        }
        @if (m.delivery; as d) {
          <footer class="delivery" data-testid="delivery">
            @switch (d.status) {
              @case ('queued') {
                <rs-badge tone="neutral" icon="clock" size="sm">Queued</rs-badge>
                <span class="muted">Sending{{ d.attempts > 0 ? ' (retrying)' : '' }}…</span>
              }
              @case ('sent') {
                <rs-badge tone="success" icon="check" size="sm">Sent</rs-badge>
                @if (d.sentAt) {
                  <span class="muted">{{ formatDateTime(d.sentAt) }}</span>
                }
              }
              @case ('failed') {
                <rs-badge tone="danger" icon="circle-alert" size="sm">Not delivered</rs-badge>
                <span class="muted">
                  {{ d.attempts }} {{ d.attempts === 1 ? 'attempt' : 'attempts' }}
                  @if (d.lastError) {
                    · {{ d.lastError }}
                  }
                </span>
                @if (canRetry()) {
                  <button
                    type="button"
                    rsButton
                    size="sm"
                    variant="secondary"
                    [loading]="retrying()"
                    (click)="retry.emit(m)"
                  >
                    <rs-icon name="refresh-cw" /> Retry sending
                  </button>
                }
              }
            }
          </footer>
        }
      </article>
    }
  `,
  styleUrl: './thread-message.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ThreadMessageComponent {
  private readonly sanitizer = inject(DomSanitizer);

  readonly message = input.required<Message>();
  readonly author = input.required<string>();
  readonly now = input(Date.now());
  readonly canRetry = input(false);
  /** Phishing signal for inbound mail (look-alike domain), shown as a badge. */
  readonly warning = input<string | null>(null);
  readonly retrying = input(false);
  readonly retry = output<Message>();

  private readonly body = viewChild<ElementRef<HTMLElement>>('body');

  protected readonly formatDateTime = formatDateTime;
  protected readonly formatRelative = formatRelative;

  /** An AI answer sent automatically in an AI-first widget chat (ADR-0019). */
  protected readonly aiAnswer = computed(() => this.message().chat?.kind === 'answer');
  /** Fixed system lines of an AI-first chat render as centred event lines. */
  protected readonly eventLine = computed(() => {
    const chat = this.message().chat;
    return !!chat && chat.kind !== 'answer';
  });
  /** The assistant name the visitor saw (stored per message; older messages have none). */
  private readonly assistantName = computed(() => {
    const name = this.message().chat?.assistantName?.trim() ?? '';
    return name.length > 0 ? name : AI_ANSWERS_DEFAULT_ASSISTANT_NAME;
  });
  /** "Asha (AI)"; the default name already says it is the AI assistant. */
  protected readonly displayName = computed(() => {
    if (!this.aiAnswer()) return this.author();
    const name = this.assistantName();
    return name === AI_ANSWERS_DEFAULT_ASSISTANT_NAME ? name : `${name} (AI)`;
  });

  protected readonly kindLabel = computed(() => {
    const m = this.message();
    if (m.chat?.kind === 'answer') return 'AI answer (sent automatically)';
    if (m.direction === 'internal') return 'Internal note';
    if (m.direction === 'in') return m.authorType === 'customer' ? 'Customer' : 'Inbound';
    return m.authorType === 'ai' ? 'AI reply' : 'Reply';
  });

  /** Inbound mail whose sender failed SPF/DKIM/DMARC. */
  protected readonly unverified = computed(() => {
    const email = this.message().email;
    return email?.senderVerified === false;
  });

  protected readonly label = computed(
    () =>
      `${this.kindLabel()} from ${this.displayName()}, ${formatDateTime(this.message().createdAt)}`,
  );

  /**
   * The plain text to show; empty (no paragraph at all) for a message that is only files, and
   * for the automatic "Attached <name>" caption older widget messages carry (ADR-0023).
   */
  protected readonly bodyText = computed(() => {
    const m = this.message();
    return displayMessageText(m.text, m.attachments);
  });

  protected readonly safeHtml = computed(() => {
    const html = this.message().html;
    if (!html) return null;
    const clean = this.sanitizer.sanitize(SecurityContext.HTML, html) ?? '';
    return clean.trim() ? blockRemoteImages(clean) : null;
  });

  constructor() {
    afterRenderEffect(() => {
      const el = this.body()?.nativeElement;
      this.safeHtml();
      if (el) hardenLinks(el);
    });
  }
}
