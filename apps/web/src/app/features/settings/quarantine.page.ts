import { ChangeDetectionStrategy, Component, type OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type QuarantineEntry } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { TicketApi } from '../tickets/data/ticket-api';

const PAGE = 50;

const REASONS: Record<QuarantineEntry['reason'], { label: string; tone: BadgeTone; hint: string }> =
  {
    throttled: {
      label: 'Flood cap',
      tone: 'warning',
      hint: 'Held back because too much mail arrived at once.',
    },
    transient_exhausted: {
      label: 'Retries used up',
      tone: 'warning',
      hint: 'Processing kept failing for a temporary reason.',
    },
    poison: {
      label: 'Could not process',
      tone: 'danger',
      hint: 'The message broke ingestion; release it only if you trust it.',
    },
  };

/**
 * Inbound quarantine (admins, `channels.manage`): mail held back by the flood caps or failed
 * ingestion. Metadata only (sender, subject, size); the content is never shown here. A held
 * message can be released once, which ingests it as if it had just arrived.
 */
@Component({
  selector: 'rs-quarantine-page',
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonDirective,
    EmptyStateComponent,
    ErrorStateComponent,
    PageHeaderComponent,
    SkeletonComponent,
  ],
  template: `
    <rs-page-header
      heading="Held inbound mail"
      description="Email that was held back instead of becoming a ticket. Only the sender, subject and size are shown; release a message to ingest it."
    />
    <section class="section" aria-labelledby="q-title" data-testid="quarantine">
      <div class="section-head">
        <div>
          <h2 id="q-title">Held messages</h2>
          <p>Each message can be released once. Sender names are not verified.</p>
        </div>
      </div>
      @let list = entries();
      @if (loadError(); as error) {
        <rs-error-state [error]="error" heading="Could not load held mail" (retry)="load()" />
      } @else if (list) {
        @if (summarised() > 0) {
          <p class="section-body muted" data-testid="quarantine-summarised">
            {{ summarised() }} more {{ summarised() === 1 ? 'message was' : 'messages were' }}
            only counted in the last 7 days (over the storage cap), so
            {{ summarised() === 1 ? 'it cannot' : 'they cannot' }} be released.
          </p>
        }
        @if (list.length === 0) {
          <rs-empty-state size="sm" icon="inbox" heading="No held mail" />
        } @else {
          <ul class="rows" role="list">
            @for (e of list; track e.id) {
              <li class="row" data-testid="quarantine-row">
                <div class="row-main">
                  <span class="row-title">
                    {{ e.subject || '(no subject)' }}
                    <rs-badge
                      size="sm"
                      [tone]="reasons[e.reason].tone"
                      [attr.title]="reasons[e.reason].hint"
                    >
                      {{ reasons[e.reason].label }}
                    </rs-badge>
                    @if (!e.senderVerified) {
                      <rs-badge size="sm" tone="warning">Unverified sender</rs-badge>
                    }
                  </span>
                  <span class="row-sub">
                    {{ e.from || 'Unknown sender' }} · {{ formatDateTime(e.createdAt) }} ·
                    {{ size(e.size) }}
                    @if (e.payload === 'truncated') {
                      · stored in part
                    }
                  </span>
                </div>
                <div class="row-actions">
                  @if (e.releasedAt) {
                    <span class="muted" data-testid="quarantine-released">
                      Released {{ formatDateTime(e.releasedAt) }}
                      @if (e.releasedTicketId) {
                        · <a [routerLink]="['/tickets', e.releasedTicketId]">open ticket</a>
                      }
                    </span>
                  } @else if (e.releasable) {
                    <button
                      type="button"
                      rsButton
                      size="sm"
                      variant="secondary"
                      [loading]="releasing() === e.id"
                      [disabled]="releasing() !== null"
                      (click)="release(e)"
                      data-testid="quarantine-release"
                    >
                      Release
                    </button>
                  } @else {
                    <span class="muted">
                      {{ e.payload === 'none' ? 'Only metadata kept' : 'Cannot be released' }}
                    </span>
                  }
                </div>
              </li>
            }
          </ul>
          @if (hasMore()) {
            <div class="more">
              <button
                type="button"
                rsButton
                variant="secondary"
                [loading]="loadingMore()"
                (click)="more()"
              >
                Show older messages
              </button>
            </div>
          }
        }
      } @else {
        <div class="state" aria-busy="true"><rs-skeleton [lines]="4" /></div>
      }
    </section>
  `,
  styleUrl: './settings.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class QuarantinePageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(TicketApi);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);

  protected readonly formatDateTime = formatDateTime;
  protected readonly reasons = REASONS;
  protected readonly entries = signal<readonly QuarantineEntry[] | null>(null);
  protected readonly summarised = signal(0);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly hasMore = signal(false);
  protected readonly loadingMore = signal(false);
  protected readonly releasing = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return;
    this.loadError.set(null);
    this.entries.set(null);
    try {
      const res = await firstValueFrom(this.api.quarantine(ws));
      this.entries.set(res.entries);
      this.summarised.set(res.summarised);
      this.hasMore.set(res.entries.length === PAGE);
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  protected async more(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    const before = this.entries()?.at(-1)?.createdAt;
    if (!ws || !before) return;
    this.loadingMore.set(true);
    try {
      const res = await firstValueFrom(this.api.quarantine(ws, before));
      const seen = new Set(this.entries()?.map((e) => e.id));
      this.entries.update((list) => [
        ...(list ?? []),
        ...res.entries.filter((e) => !seen.has(e.id)),
      ]);
      this.hasMore.set(res.entries.length === PAGE);
    } catch (err: unknown) {
      this.toast.error('Could not load older messages', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  protected async release(entry: QuarantineEntry): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws || this.releasing()) return;
    const ok = await this.confirm.ask({
      title: 'Release this message?',
      message:
        'It is ingested as if it had just arrived and may open a ticket. A message can be released only once.' +
        (entry.senderVerified ? '' : ' The sender failed email checks.') +
        (entry.reason === 'poison'
          ? ' It failed processing before; release it only if you trust it.'
          : ''),
      confirmLabel: 'Release',
      tone: entry.reason === 'poison' || !entry.senderVerified ? 'danger' : 'default',
    });
    if (!ok) return;
    this.releasing.set(entry.id);
    try {
      const res = await firstValueFrom(this.api.releaseQuarantine(ws, entry.id));
      const releasedAt = new Date().toISOString();
      this.entries.update((list) =>
        (list ?? []).map((e) =>
          e.id === entry.id
            ? { ...e, releasable: false, releasedAt, releasedTicketId: res.ticketId }
            : e,
        ),
      );
      this.toast.success(
        res.status === 'duplicate' ? 'Already ingested earlier' : 'Message released',
        res.status === 'duplicate'
          ? { description: 'The same message had already arrived; nothing new was created.' }
          : {},
      );
    } catch (err: unknown) {
      this.toast.error('Could not release the message', { description: toAppError(err).message });
      void this.load();
    } finally {
      this.releasing.set(null);
    }
  }

  protected size(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
}
