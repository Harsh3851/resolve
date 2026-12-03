import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { AI_CHAT_IDLE_RESOLVE_MINUTES } from '@resolve/shared';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import {
  AiChatAnalyticsApi,
  type AiChatSummary,
  aiChatStats,
  formatRate,
  lastDays,
  rateTiles,
} from './ai-chat-analytics';

/**
 * AI chat card for the Analytics page (ADR-0019): AI resolution rate (confirmed, and assumed
 * shown apart and explained), handover rate with the top reasons, and answer helpfulness; a
 * rate without a denominator shows a dash ("No data yet" to screen readers). Pass `summary`
 * when the page already loaded `getAnalyticsSummary`; otherwise it loads the last `days` itself.
 */
@Component({
  selector: 'rs-ai-chat-analytics-card',
  imports: [ButtonDirective, CalloutComponent, IconComponent, SkeletonComponent],
  template: `
    <section
      class="panel"
      aria-labelledby="ai-chat-analytics-title"
      data-testid="ai-chat-analytics"
    >
      <header class="panel-head">
        <h2 id="ai-chat-analytics-title"><rs-icon name="bot" [size]="16" /> AI chat answers</h2>
        <span class="muted">{{ rangeLabel() }}</span>
      </header>
      <div class="panel-body">
        @if (error(); as e) {
          <rs-callout tone="danger" heading="AI chat figures could not be loaded">
            {{ e.message }}
            <button rsCalloutActions type="button" rsButton size="sm" (click)="reload()">
              Try again
            </button>
          </rs-callout>
        } @else {
          @if (stats(); as s) {
            @if (s.started === 0 && s.ended === 0) {
              <p class="muted" data-testid="ai-chat-analytics-empty">
                No AI-first chats in this range. Turn on AI answers in Settings > Chat widget to let
                the assistant answer first.
              </p>
            } @else {
              <ul class="tiles" role="list">
                @for (t of tiles(); track t.id) {
                  <li class="tile" [attr.data-tile]="t.id">
                    <span class="label">{{ t.label }}</span>
                    <span class="value" [attr.data-testid]="'ai-rate-' + t.id">
                      @if (t.value === null) {
                        <span aria-hidden="true">–</span
                        ><span class="rs-visually-hidden">No data yet</span>
                      } @else {
                        {{ rate(t.value) }}
                      }
                    </span>
                    <span class="def">{{ t.detail }}</span>
                  </li>
                }
              </ul>
              <p class="muted" data-testid="ai-chat-analytics-explain">
                <strong>Confirmed</strong> means the customer answered "Yes" when asked whether the
                answer solved it; chats reopened later are subtracted.
                <strong>Assumed</strong> means no reply for {{ idleMinutes }} minutes after an AI
                answer. Silence is not proof, so assumed resolutions are never added to the AI
                resolution rate.
              </p>
              @if (s.topReasons.length) {
                <div>
                  <h3 class="sub" id="ai-reasons-title">Top handover reasons</h3>
                  <ul
                    class="bars"
                    role="list"
                    aria-labelledby="ai-reasons-title"
                    data-testid="ai-reasons"
                  >
                    @for (r of s.topReasons; track r.reason) {
                      <li class="bar-row">
                        <span class="bar-label">{{ r.label }}</span>
                        <span class="bar-track" aria-hidden="true"
                          ><span class="bar" [style.width.%]="r.share * 100"></span
                        ></span>
                        <span class="bar-value">{{ r.count }} · {{ rate(r.share) }}</span>
                      </li>
                    }
                  </ul>
                </div>
              }
              <p class="muted">
                {{ s.started }} AI-first chats started · {{ s.answeredTurns }} answers sent
                @if (s.medianAnswerSec !== null) {
                  · median answer time {{ s.medianAnswerSec.toFixed(1) }} s
                }
              </p>
            }
          } @else {
            <rs-skeleton [lines]="3" />
          }
        }
      </div>
    </section>
  `,
  styles: `
    /* Full width in the Analytics page's panel grid (ignored outside a grid). */
    :host {
      display: block;
      grid-column: 1 / -1;
      min-width: 0;
    }
    .panel {
      display: flex;
      flex-direction: column;
      min-width: 0;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-lg);
      background: var(--rs-surface-raised);
      box-shadow: var(--rs-highlight);
    }
    .panel-head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: var(--rs-space-1) var(--rs-space-3);
      padding: var(--rs-space-4) var(--rs-space-5);
      border-bottom: 1px solid var(--rs-border);
    }
    h2 {
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-1-5);
      margin: 0;
      font: var(--rs-text-title-sm);
    }
    .panel-body {
      display: grid;
      gap: var(--rs-space-3);
      padding: var(--rs-space-4) var(--rs-space-5) var(--rs-space-5);
    }
    .muted,
    .def {
      margin: 0;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    .tiles {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
      gap: var(--rs-space-3);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .tile {
      display: grid;
      gap: var(--rs-space-1);
      align-content: start;
      min-width: 0;
      padding: var(--rs-space-3);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
    }
    .label {
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
    .value {
      color: var(--rs-text);
      font: var(--rs-text-title);
      font-variant-numeric: tabular-nums;
    }
    .sub {
      margin: 0 0 var(--rs-space-2);
      color: var(--rs-text-muted);
      font: var(--rs-text-overline);
      letter-spacing: var(--rs-tracking-overline);
      text-transform: uppercase;
    }
    .bars {
      display: grid;
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .bar-row {
      display: grid;
      grid-template-columns: minmax(8rem, 14rem) minmax(4rem, 1fr) auto;
      align-items: center;
      gap: var(--rs-space-2);
      font: var(--rs-text-body-sm);
    }
    .bar-track {
      height: 0.5rem;
      border-radius: var(--rs-radius-full);
      background: var(--rs-surface-sunken);
    }
    .bar {
      display: block;
      height: 100%;
      min-width: 4px;
      border-radius: 0 4px 4px 0;
      background: var(--rs-accent);
    }
    .bar-value {
      color: var(--rs-text);
      font-variant-numeric: tabular-nums;
    }
    @media (max-width: 47.99rem) {
      .panel-head,
      .panel-body {
        padding-inline: var(--rs-space-4);
      }
    }
    @media (max-width: 30rem) {
      .bar-row {
        grid-template-columns: minmax(0, 1fr) auto;
      }
      .bar-track {
        grid-column: 1 / -1;
        grid-row: 2;
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiChatAnalyticsCardComponent {
  /** The `aiChat` block of a summary the page already has; omit to let the card load it. */
  readonly summary = input<AiChatSummary | null>(null);
  /** Range label shown in the header when `summary` is passed in. */
  readonly label = input<string | null>(null);
  /** Days to load when no summary is passed in. */
  readonly days = input(30);

  private readonly api = inject(AiChatAnalyticsApi);
  private readonly auth = inject(AuthService);

  protected readonly rate = formatRate;
  private readonly loaded = signal<AiChatSummary | null>(null);
  protected readonly error = signal<AppError | null>(null);
  private seq = 0;

  protected readonly stats = computed(() => {
    const s = this.summary() ?? this.loaded();
    return s ? aiChatStats(s) : null;
  });
  protected readonly tiles = computed(() => {
    const s = this.stats();
    return s ? rateTiles(s) : [];
  });
  protected readonly idleMinutes = AI_CHAT_IDLE_RESOLVE_MINUTES;
  protected readonly rangeLabel = computed(() => this.label() ?? `Last ${this.days()} days`);

  constructor() {
    effect(() => {
      const ws = this.auth.activeWorkspace()?.id ?? null;
      const given = this.summary();
      const days = this.days();
      untracked(() => {
        if (!given && ws) void this.load(ws, days);
      });
    });
  }

  protected reload(): void {
    const ws = this.auth.activeWorkspace()?.id;
    if (ws) void this.load(ws, this.days());
  }

  private async load(ws: string, days: number): Promise<void> {
    const seq = ++this.seq;
    this.error.set(null);
    try {
      const res = await firstValueFrom(this.api.summary(ws, lastDays(days)));
      if (seq === this.seq) this.loaded.set(res.aiChat);
    } catch (err: unknown) {
      if (seq === this.seq) this.error.set(toAppError(err));
    }
  }
}
