import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  inject,
  input,
  signal,
} from '@angular/core';
import {
  WEBHOOK_DELIVERY_STATUSES,
  type WebhookDelivery,
  type WebhookDeliveryDetail,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../../core/api/app-error';
import { formatDateTime, formatRelative } from '../../../core/format/date';
import { BadgeComponent, type BadgeTone } from '../../../ui/badge/badge.component';
import { ButtonDirective } from '../../../ui/button/button.directive';
import { CommitSelectComponent } from '../../../ui/forms/commit-select.component';
import { type SelectOption } from '../../../ui/forms/select.component';
import { EmptyStateComponent } from '../../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../../ui/error-state/error-state.component';
import { SkeletonComponent } from '../../../ui/skeleton/skeleton.component';
import { ToastService } from '../../../ui/toast/toast.service';
import { type WebhookDeliveryStatus, WebhooksApi } from './webhooks-api';

export const DELIVERY_STATUS: Record<WebhookDeliveryStatus, { label: string; tone: BadgeTone }> = {
  pending: { label: 'Pending', tone: 'info' },
  succeeded: { label: 'Delivered', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  dead: { label: 'Gave up', tone: 'danger' },
};

/** "200", "timeout", "no response yet". */
export function deliveryResult(d: Pick<WebhookDelivery, 'lastStatusCode' | 'lastError'>): string {
  if (d.lastStatusCode !== null) return `HTTP ${d.lastStatusCode}`;
  if (d.lastError) return d.lastError.replace(/_/g, ' ');
  return 'no response yet';
}

/** A finished, non-test delivery can be queued again (same event id). */
export function canRedeliver(d: WebhookDelivery): boolean {
  return d.status !== 'pending' && d.eventType !== 'webhook.ping';
}

/** Delivery log of one endpoint (newest first, 30 days): filter, page, inspect, redeliver. */
@Component({
  selector: 'rs-webhook-deliveries',
  imports: [
    BadgeComponent,
    CommitSelectComponent,
    ButtonDirective,
    EmptyStateComponent,
    ErrorStateComponent,
    SkeletonComponent,
  ],
  template: `
    <div class="log" data-testid="webhook-deliveries">
      <div class="log-head">
        <h3 [id]="headingId()">Recent deliveries</h3>
        <span class="filter">
          <label [for]="headingId() + '-status'">Status</label>
          <rs-commit-select
            [inputId]="headingId() + '-status'"
            [options]="statusOptions"
            [value]="status()"
            (commit)="setStatus($event)"
          />
        </span>
        <button type="button" rsButton size="sm" variant="ghost" (click)="reload()">Refresh</button>
      </div>
      @let list = deliveries();
      @if (error(); as e) {
        <rs-error-state [error]="e" heading="Could not load deliveries" (retry)="reload()" />
      } @else if (!list) {
        <div aria-busy="true"><rs-skeleton [lines]="3" /></div>
      } @else if (list.length === 0) {
        <rs-empty-state
          size="sm"
          icon="webhook"
          heading="No deliveries yet"
          [description]="
            status()
              ? 'Nothing with this status in the last 30 days.'
              : 'Events and test pings sent to this endpoint appear here for 30 days.'
          "
          [headingLevel]="3"
        />
      } @else {
        <ul class="deliveries" role="list" [attr.aria-labelledby]="headingId()">
          @for (d of list; track d.id) {
            <li class="delivery" data-testid="webhook-delivery">
              <div class="delivery-row">
                <code class="event">{{ d.eventType }}</code>
                <rs-badge size="sm" [tone]="statusInfo[d.status].tone">{{
                  statusInfo[d.status].label
                }}</rs-badge>
                <span class="muted"
                  >{{ result(d) }} · {{ d.attempts }}
                  {{ d.attempts === 1 ? 'attempt' : 'attempts' }} ·
                  <time [attr.datetime]="d.createdAt" [title]="formatDateTime(d.createdAt)">{{
                    formatRelative(d.createdAt)
                  }}</time></span
                >
                <span class="actions">
                  <button
                    type="button"
                    rsButton
                    size="sm"
                    variant="ghost"
                    [attr.aria-expanded]="openId() === d.id"
                    [attr.aria-label]="
                      (openId() === d.id ? 'Hide' : 'Show') +
                      ' details of ' +
                      d.eventType +
                      ' delivery'
                    "
                    (click)="toggle(d)"
                  >
                    {{ openId() === d.id ? 'Hide' : 'Details' }}
                  </button>
                  @if (canRedeliver(d)) {
                    <button
                      type="button"
                      rsButton
                      size="sm"
                      variant="secondary"
                      [loading]="redelivering() === d.id"
                      [attr.aria-label]="'Redeliver ' + d.eventType"
                      (click)="redeliver(d)"
                    >
                      Redeliver
                    </button>
                  }
                </span>
              </div>
              @if (openId() === d.id) {
                @let detail = details()[d.id];
                @if (detail) {
                  <div class="detail" data-testid="webhook-delivery-detail">
                    <p class="muted">
                      Event id <code>{{ detail.eventId }}</code>
                      @if (detail.nextAttemptAt) {
                        · next attempt {{ formatDateTime(detail.nextAttemptAt) }}
                      }
                    </p>
                    <h4>Attempts</h4>
                    <ol class="attempts">
                      @for (a of detail.log; track a.attempt) {
                        <li>
                          #{{ a.attempt }} · {{ formatDateTime(a.at) }} ·
                          {{
                            a.statusCode !== null
                              ? 'HTTP ' + a.statusCode
                              : (a.error ?? 'no response')
                          }}
                          · {{ a.durationMs }} ms
                          @if (a.responseSnippet) {
                            <pre class="code">{{ a.responseSnippet }}</pre>
                          }
                        </li>
                      } @empty {
                        <li>No attempt yet.</li>
                      }
                    </ol>
                    <h4>Request body</h4>
                    <pre class="code" tabindex="0" aria-label="Request body">{{
                      pretty(detail.request.body)
                    }}</pre>
                  </div>
                } @else {
                  <div class="detail" aria-busy="true"><rs-skeleton [lines]="2" /></div>
                }
              }
            </li>
          }
        </ul>
        @if (nextCursor()) {
          <div class="more">
            <button
              type="button"
              rsButton
              size="sm"
              variant="secondary"
              [loading]="loadingMore()"
              (click)="more()"
            >
              Show older deliveries
            </button>
          </div>
        }
      }
    </div>
  `,
  styleUrl: '../settings.shared.scss',
  styles: `
    :host {
      display: block;
    }
    .log {
      padding: var(--rs-space-3) var(--rs-space-4) var(--rs-space-4);
      border-top: 1px dashed var(--rs-border);
      background: var(--rs-surface-sunken);
    }
    .log-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--rs-space-2) var(--rs-space-3);
      margin-bottom: var(--rs-space-3);

      h3 {
        margin-right: auto;
        font: var(--rs-text-body-strong);
      }
    }
    .filter {
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-2);
      font: var(--rs-text-body-sm);
    }
    .deliveries {
      display: grid;
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .delivery {
      min-width: 0;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-raised);
    }
    .delivery-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--rs-space-1-5) var(--rs-space-2-5);
      padding: var(--rs-space-2) var(--rs-space-3);
    }
    .event {
      font-family: var(--rs-font-mono, monospace);
      font-size: 0.8125rem;
    }
    .actions {
      display: inline-flex;
      gap: var(--rs-space-1-5);
      margin-inline-start: auto;
    }
    .detail {
      padding: 0 var(--rs-space-3) var(--rs-space-3);

      h4 {
        margin: var(--rs-space-3) 0 var(--rs-space-1);
        font: var(--rs-text-body-strong);
      }
    }
    .attempts {
      margin: 0;
      padding-left: 1.2rem;
      font: var(--rs-text-body-sm);
    }
    pre.code {
      max-height: 16rem;
      margin: var(--rs-space-1) 0 0;
      padding: var(--rs-space-2) var(--rs-space-3);
      overflow: auto;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-sunken);
      font-family: var(--rs-font-mono, monospace);
      font-size: 0.75rem;
      white-space: pre-wrap;
      word-break: break-word;

      &:focus-visible {
        outline: 2px solid var(--rs-focus-ring);
        outline-offset: 2px;
      }
    }
    .more {
      border-top: 0;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WebhookDeliveriesComponent implements OnInit {
  private readonly api = inject(WebhooksApi);
  private readonly toast = inject(ToastService);

  readonly workspaceId = input.required<string>();
  readonly endpointId = input.required<string>();

  protected readonly statusInfo = DELIVERY_STATUS;
  protected readonly statusOptions: readonly SelectOption[] = [
    { value: '', label: 'All' },
    ...WEBHOOK_DELIVERY_STATUSES.map((s) => ({ value: s, label: DELIVERY_STATUS[s].label })),
  ];
  protected readonly result = deliveryResult;
  protected readonly canRedeliver = canRedeliver;
  protected readonly formatDateTime = formatDateTime;
  protected readonly formatRelative = formatRelative;

  protected readonly status = signal<'' | WebhookDeliveryStatus>('');
  protected readonly deliveries = signal<readonly WebhookDelivery[] | null>(null);
  protected readonly nextCursor = signal<string | null>(null);
  protected readonly error = signal<AppError | null>(null);
  protected readonly loadingMore = signal(false);
  protected readonly openId = signal<string | null>(null);
  protected readonly details = signal<Readonly<Record<string, WebhookDeliveryDetail>>>({});
  protected readonly redelivering = signal<string | null>(null);

  private seq = 0;

  protected headingId(): string {
    return `webhook-deliveries-${this.endpointId()}`;
  }

  ngOnInit(): void {
    void this.reload();
  }

  /** Reloads the first page (after a test ping, a redelivery or a filter change). */
  async reload(): Promise<void> {
    const seq = ++this.seq;
    this.error.set(null);
    try {
      const status = this.status();
      const page = await firstValueFrom(
        this.api.deliveries(this.workspaceId(), this.endpointId(), status ? { status } : {}),
      );
      if (seq !== this.seq) return;
      this.deliveries.set(page.deliveries);
      this.nextCursor.set(page.nextCursor);
    } catch (err: unknown) {
      if (seq === this.seq) this.error.set(toAppError(err));
    }
  }

  protected setStatus(value: string): void {
    this.status.set(
      (WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(value)
        ? (value as WebhookDeliveryStatus)
        : '',
    );
    this.deliveries.set(null);
    void this.reload();
  }

  protected async more(): Promise<void> {
    const before = this.nextCursor();
    if (!before) return;
    this.loadingMore.set(true);
    try {
      const status = this.status();
      const page = await firstValueFrom(
        this.api.deliveries(this.workspaceId(), this.endpointId(), {
          before,
          ...(status ? { status } : {}),
        }),
      );
      this.deliveries.update((list) => [...(list ?? []), ...page.deliveries]);
      this.nextCursor.set(page.nextCursor);
    } catch (err: unknown) {
      this.toast.error('Could not load older deliveries', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  protected async toggle(d: WebhookDelivery): Promise<void> {
    if (this.openId() === d.id) {
      this.openId.set(null);
      return;
    }
    this.openId.set(d.id);
    if (this.details()[d.id]) return;
    try {
      const { delivery } = await firstValueFrom(
        this.api.delivery(this.workspaceId(), this.endpointId(), d.id),
      );
      this.details.update((all) => ({ ...all, [d.id]: delivery }));
    } catch (err: unknown) {
      this.openId.set(null);
      this.toast.error('Could not load the delivery', { description: toAppError(err).message });
    }
  }

  protected async redeliver(d: WebhookDelivery): Promise<void> {
    this.redelivering.set(d.id);
    try {
      await firstValueFrom(this.api.redeliver(this.workspaceId(), this.endpointId(), d.id));
      this.toast.success('Queued for delivery again', {
        description: 'Same event id, so your receiver can ignore it if it already has it.',
      });
      this.details.update((all) =>
        Object.fromEntries(Object.entries(all).filter(([id]) => id !== d.id)),
      );
      await this.reload();
    } catch (err: unknown) {
      this.toast.error('Not redelivered', { description: toAppError(err).message });
    } finally {
      this.redelivering.set(null);
    }
  }

  /** The body as sent, indented when it is JSON. */
  protected pretty(body: string): string {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      return body;
    }
  }
}
