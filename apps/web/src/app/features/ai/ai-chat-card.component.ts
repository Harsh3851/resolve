import { LiveAnnouncer } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { type AiChatDetail, type Ticket } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { ToastService } from '../../ui/toast/toast.service';
import { AiApi } from './data/ai-api';
import {
  GATE_LABELS,
  chatHeadline,
  defangText,
  feedbackLabel,
  handoverWhy,
  sentimentBucket,
  topicLabel,
  turnDecisionLabel,
  turnRows,
} from './data/ai-chat';

const SENTIMENT_TEXT = { negative: 'Negative', neutral: 'Neutral', positive: 'Positive' } as const;

/**
 * The AI summary card of an AI-first widget chat (ADR-0019), at the top of the AI panel: what
 * the AI understood, what it tried (articles shown, feedback), why it handed over, who the
 * visitor is, and a "Take over" button while the AI still answers. Model-derived text is plain
 * and defanged; nothing from the customer is a link.
 */
@Component({
  selector: 'rs-ai-chat-card',
  imports: [BadgeComponent, ButtonDirective, IconComponent, RouterLink],
  template: `
    @let c = chat();
    <section
      class="card"
      [attr.data-state]="c.state"
      aria-labelledby="ai-chat-title"
      data-testid="ai-chat-card"
    >
      <header class="card-head">
        <h3 id="ai-chat-title" class="headline">
          <rs-icon name="bot" [size]="16" />
          <span data-testid="ai-chat-headline">{{ headline() }}</span>
        </h3>
        @if ((c.state === 'ai_active' || c.state === 'ai_resolved') && canTakeOver()) {
          <button
            type="button"
            rsButton
            size="sm"
            variant="primary"
            [loading]="taking()"
            (click)="takeOver()"
            data-testid="ai-take-over"
          >
            Take over
          </button>
        }
      </header>
      @if (c.state === 'ai_active') {
        <p class="muted">
          No SLA runs while the AI answers. Taking over, replying, assigning or changing the status
          stops the AI and starts the SLA.
        </p>
      } @else if (c.state === 'ai_resolved') {
        <p class="muted">
          The AI resolved this chat. Taking over reopens it for the team, starts the SLA and tells
          the customer a teammate joined.
        </p>
      }

      <dl class="facts">
        @if (c.summary.intent; as intent) {
          <div class="fact wide">
            <dt>AI summary of the customer's messages</dt>
            <dd data-testid="ai-chat-intent">{{ defang(intent) }}</dd>
          </div>
        }
        @if (why(); as reason) {
          <div class="fact wide">
            <dt>Why it handed over</dt>
            <dd data-testid="ai-chat-why">
              {{ reason }}
              @if (c.handover; as h) {
                <span class="muted">· {{ gateLabels[h.gate] }}</span>
              }
            </dd>
          </div>
        }
        @if (sentiment(); as s) {
          <div class="fact">
            <dt>Sentiment</dt>
            <dd>{{ sentimentText[s] }}</dd>
          </div>
        }
        @if (topic(); as tp) {
          <div class="fact">
            <dt>Topic</dt>
            <dd>{{ tp }}</dd>
          </div>
        }
        <div class="fact">
          <dt>Visitor</dt>
          <dd>
            @if (c.summary.visitorVerified) {
              <rs-badge tone="success" size="sm" icon="shield-check">Verified</rs-badge>
              {{ ticket().customer.email }}
            } @else {
              Anonymous visitor
            }
          </dd>
        </div>
        @if (c.summary.followUpEmail; as email) {
          <div class="fact">
            <dt>Follow-up email (unverified)</dt>
            <dd data-testid="ai-chat-follow-up">{{ email }}</dd>
          </div>
        }
        <div class="fact">
          <dt>AI answers sent</dt>
          <dd>{{ c.turns }}</dd>
        </div>
        <div class="fact">
          <dt>Chat started</dt>
          <dd>{{ formatDateTime(c.startedAt) }}</dd>
        </div>
      </dl>

      @if (c.turnLog.length) {
        <div class="tried">
          <h4 class="sub">What was tried</h4>
          <ol class="turns" role="list" data-testid="ai-chat-turns">
            @for (row of rows(); track $index) {
              @let turn = row.turn;
              <li class="turn">
                <span class="turn-head">
                  <strong>{{ row.label }}</strong>
                  <time [attr.datetime]="turn.at">{{ formatDateTime(turn.at) }}</time>
                  <rs-badge
                    size="sm"
                    [tone]="turn.decision === 'answered' ? 'success' : 'warning'"
                    >{{ decisionLabel(turn) }}</rs-badge
                  >
                  @if (feedback(turn); as f) {
                    <span class="muted">{{ f }}</span>
                  }
                </span>
                @if (turn.decision === 'answered' && row.articles.length) {
                  <span class="articles">
                    Articles shown:
                    @for (a of row.articles; track a.documentId; let last = $last) {
                      <a [routerLink]="['/knowledge', a.documentId]">{{ a.title }}</a>{{
                        last ? '' : ', '
                      }}
                    }
                  </span>
                }
              </li>
            }
          </ol>
          <details class="details" data-testid="ai-chat-details">
            <summary>Turn details (checks and sources)</summary>
            <ul role="list">
              @for (row of rows(); track $index) {
                @let turn = row.turn;
                <li>
                  <strong>{{ row.label }}</strong>: {{ gateLabels[turn.gate] }} ·
                  {{ turn.checks.sentences }}
                  {{ turn.checks.sentences === 1 ? 'sentence' : 'sentences' }} · judge
                  {{ turn.checks.judge }}
                  @if (turn.checks.heldBack.length) {
                    · held back: {{ turn.checks.heldBack.join(', ') }}
                  }
                  @if (turn.latencyMs !== null) {
                    · {{ (turn.latencyMs / 1000).toFixed(1) }} s
                  }
                  @if (row.articles.length) {
                    <ul role="list" class="sources">
                      @for (a of row.articles; track a.documentId) {
                        <li>
                          {{ a.title }} (similarity {{ a.similarity.toFixed(2)
                          }}{{ a.verified ? ', verified' : '' }})
                        </li>
                      }
                    </ul>
                  }
                </li>
              }
            </ul>
          </details>
        </div>
      }
    </section>
  `,
  styles: `
    :host {
      display: block;
    }
    .card {
      display: grid;
      gap: var(--rs-space-2);
      padding: var(--rs-space-3);
      border: 1px solid var(--rs-border);
      border-left: 3px solid var(--rs-accent-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface);
    }
    .card[data-state='handed_over'] {
      border-left-color: var(--rs-warning-border);
    }
    .card[data-state='ai_resolved'] {
      border-left-color: var(--rs-success-border);
    }
    .card-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--rs-space-2);
    }
    .headline {
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-1-5);
      margin: 0;
      font: var(--rs-text-body-strong);
    }
    .muted {
      margin: 0;
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
    .facts {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
      gap: var(--rs-space-2) var(--rs-space-3);
      margin: 0;
    }
    .fact {
      min-width: 0;
    }
    .fact.wide {
      grid-column: 1 / -1;
    }
    dt {
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
    dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .sub {
      margin: 0 0 var(--rs-space-1);
      color: var(--rs-text-muted);
      font: var(--rs-text-overline);
      letter-spacing: var(--rs-tracking-overline);
      text-transform: uppercase;
    }
    .turns,
    .details ul {
      display: grid;
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .turn {
      display: grid;
      gap: var(--rs-space-1);
    }
    .turn-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--rs-space-2);
    }
    .turn-head time,
    .articles {
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
    .details {
      margin-top: var(--rs-space-2);
      font: var(--rs-text-caption);
    }
    .details summary {
      cursor: pointer;
      min-height: 1.5rem;
    }
    .details .sources {
      margin-top: var(--rs-space-1);
      padding-left: var(--rs-space-4);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiChatCardComponent {
  readonly chat = input.required<AiChatDetail>();
  readonly ticket = input.required<Ticket>();
  readonly workspaceId = input.required<string>();
  /** `messages.reply`, like the take-over route. */
  readonly canTakeOver = input(false);
  /**
   * The ticket after a successful take-over (the AI stopped, the SLA started), or null when the
   * AI no longer had the chat (409): either way the card should be reloaded.
   */
  readonly takenOver = output<Ticket | null>();

  private readonly api = inject(AiApi);
  private readonly toast = inject(ToastService);
  private readonly announcer = inject(LiveAnnouncer);

  protected readonly formatDateTime = formatDateTime;
  protected readonly defang = defangText;
  protected readonly gateLabels = GATE_LABELS;
  protected readonly sentimentText = SENTIMENT_TEXT;
  protected readonly decisionLabel = turnDecisionLabel;
  protected readonly feedback = feedbackLabel;
  protected readonly taking = signal(false);

  protected readonly headline = computed(() => chatHeadline(this.chat()));
  protected readonly rows = computed(() => turnRows(this.chat().turnLog));
  protected readonly why = computed(() => handoverWhy(this.chat()));
  protected readonly sentiment = computed(() => sentimentBucket(this.chat().summary.sentiment));
  protected readonly topic = computed(() => topicLabel(this.chat().summary.topic));

  protected async takeOver(): Promise<void> {
    if (this.taking()) return;
    this.taking.set(true);
    try {
      const ticket = await firstValueFrom(
        this.api.takeOverChat(this.workspaceId(), this.ticket().id),
      );
      const reopened = this.chat().state === 'ai_resolved';
      this.takenOver.emit(ticket);
      this.toast.success('You have this chat now', {
        description: reopened
          ? 'It is open again for the team and the customer sees that a teammate joined.'
          : 'The AI has stopped and the customer sees that a teammate joined.',
      });
      void this.announcer.announce('You took over the chat from the AI assistant', 'polite');
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'AI_CHAT_NOT_ACTIVE') {
        // The AI neither answers nor resolved it any more: handed over or taken over meanwhile.
        this.toast.info('The AI no longer has this chat', {
          description: 'It is already with the team. The card shows the latest.',
        });
        this.takenOver.emit(null);
      } else {
        this.toast.error('Could not take over', { description: error.message });
      }
    } finally {
      this.taking.set(false);
    }
  }
}
