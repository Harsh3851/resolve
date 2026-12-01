import { ChangeDetectionStrategy, Component, type OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type AiCall, type AiPurpose } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { CommitSelectComponent } from '../../ui/forms/commit-select.component';
import { type SelectOption } from '../../ui/forms/select.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { AiApi } from '../ai/data/ai-api';

const OUTCOME_TONES: Record<AiCall['outcome'], BadgeTone> = {
  ok: 'success',
  cached: 'info',
  invalid_output: 'warning',
  unavailable: 'danger',
  quota_exceeded: 'warning',
};

/**
 * AI call log (admins, `audit.read`): metadata only. Purpose, provider and model, attempts
 * with their outcome and latency, tokens, redaction counts and citation validity; never the
 * prompt or the response.
 */
@Component({
  selector: 'rs-ai-calls-page',
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonDirective,
    CommitSelectComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    PageHeaderComponent,
    SkeletonComponent,
  ],
  template: `
    <rs-page-header
      heading="AI call log"
      description="Every AI call with its outcome, cost and privacy details. Prompts and responses are never stored here."
    />
    <section class="section" aria-labelledby="calls-title" data-testid="ai-calls">
      <div class="section-head">
        <div>
          <h2 id="calls-title">Calls</h2>
          <p>Entries expire after the retention period set in Settings › AI.</p>
        </div>
        <rs-commit-select
          ariaLabel="Filter by purpose"
          size="md"
          [options]="purposes"
          [value]="purpose()"
          (commit)="setPurpose($event)"
        />
      </div>
      @let list = calls();
      @if (loadError(); as error) {
        <rs-error-state [error]="error" heading="Could not load the AI call log" (retry)="load()" />
      } @else if (list) {
        @if (list.length === 0) {
          <rs-empty-state size="sm" icon="bot" heading="No AI calls yet" />
        } @else {
          <ul class="rows" role="list">
            @for (c of list; track c.id) {
              <li class="row call" data-testid="ai-call-row">
                <div class="row-main">
                  <span class="row-title">
                    {{ purposeLabels[c.purpose] }}
                    <rs-badge size="sm" [tone]="tones[c.outcome]">{{ c.outcome }}</rs-badge>
                    @if (c.ticketId) {
                      <a [routerLink]="['/tickets', c.ticketId]">ticket</a>
                    }
                  </span>
                  <span class="row-sub">
                    {{ formatDateTime(c.createdAt) }} · {{ c.provider ?? 'no provider' }}
                    {{ c.model ?? '' }} · {{ c.latencyMs }} ms · {{ c.tokensIn }}/{{
                      c.tokensOut
                    }}
                    tokens · prompt {{ c.promptVersion }}
                  </span>
                  <span class="row-sub">
                    Redaction {{ c.redaction.applied ? 'on' : 'off' }}{{ redactions(c) }}
                    @if (c.citations) {
                      · citations {{ c.citations.valid }}/{{ c.citations.total }} valid
                    }
                    @if (c.attempts.length > 1) {
                      · {{ c.attempts.length }} attempts:
                      @for (a of c.attempts; track $index) {
                        {{ a.provider }} {{ a.outcome }}{{ $last ? '' : ', ' }}
                      }
                    }
                  </span>
                </div>
              </li>
            }
          </ul>
          @if (nextBefore()) {
            <div class="more">
              <button
                type="button"
                rsButton
                variant="secondary"
                [loading]="loadingMore()"
                (click)="more()"
              >
                Show older calls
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
export class AiCallsPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(AiApi);
  private readonly toast = inject(ToastService);

  protected readonly formatDateTime = formatDateTime;
  protected readonly tones = OUTCOME_TONES;
  protected readonly purposes: readonly SelectOption[] = [
    { value: '', label: 'All purposes' },
    { value: 'triage', label: 'Triage' },
    { value: 'draft', label: 'Drafts' },
    { value: 'verify', label: 'Source checks' },
    { value: 'chat', label: 'Chat answers' },
  ];
  protected readonly calls = signal<readonly AiCall[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly purpose = signal('');
  /** `verify`: the entailment judge that checks cited draft sentences against their passages. */
  protected readonly purposeLabels: Record<AiPurpose, string> = {
    triage: 'Triage',
    draft: 'Draft',
    verify: 'Source check',
    chat: 'Chat answer',
  };
  protected readonly nextBefore = signal<string | null>(null);
  protected readonly loadingMore = signal(false);

  ngOnInit(): void {
    void this.load();
  }

  private query(before?: string) {
    const purpose = this.purpose() as AiPurpose | '';
    return { ...(before ? { before } : {}), ...(purpose ? { purpose } : {}) };
  }

  protected async load(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return;
    this.loadError.set(null);
    this.calls.set(null);
    try {
      const res = await firstValueFrom(this.api.calls(ws, this.query()));
      this.calls.set(res.calls);
      this.nextBefore.set(res.nextBefore);
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  protected setPurpose(value: string): void {
    this.purpose.set(value);
    void this.load();
  }

  protected async more(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    const before = this.nextBefore();
    if (!ws || !before) return;
    this.loadingMore.set(true);
    try {
      const res = await firstValueFrom(this.api.calls(ws, this.query(before)));
      this.calls.update((list) => [...(list ?? []), ...res.calls]);
      this.nextBefore.set(res.nextBefore);
    } catch (err: unknown) {
      this.toast.error('Could not load older calls', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  protected redactions(c: AiCall): string {
    const parts = Object.entries(c.redaction.counts)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${n} ${k}`);
    return parts.length ? ` (${parts.join(', ')} masked)` : '';
  }
}
