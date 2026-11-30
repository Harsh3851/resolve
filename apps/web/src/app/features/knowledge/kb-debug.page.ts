import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { KB_LIMITS, type KbSearchDebugResponse, type KbSearchMode } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { KbApi } from './data/kb-api';

const DROP: Record<string, string> = {
  below_min_score: 'below the score floor',
  duplicate_source: 'same document already kept',
  beyond_k: 'beyond the result count',
};

/**
 * Search debugger (owners/admins): runs a query the way drafting does and shows every
 * candidate with its vector and keyword ranks, scores, the fused rank and why it was kept or
 * dropped, plus timings and index facts.
 */
@Component({
  selector: 'rs-kb-debug-page',
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    IconComponent,
    PageHeaderComponent,
  ],
  template: `
    <div class="rs-page">
      <rs-page-header
        heading="Search debugger"
        description="See what the AI would retrieve for a question, and why each passage was kept or dropped."
      >
        <a rsPageActions rsButton variant="ghost" routerLink="/knowledge"
          ><rs-icon name="arrow-left" /> Knowledge</a
        >
      </rs-page-header>
      <form class="form" (submit)="run($event)" data-testid="kb-debug-form">
        <label class="field grow">
          <span>Question</span>
          <input
            class="rs-input"
            maxlength="500"
            [value]="q()"
            (input)="q.set($any($event.target).value)"
            data-testid="kb-debug-q"
          />
        </label>
        <label class="field">
          <span>Mode</span>
          <select data-local-state class="rs-input" (change)="mode.set($any($event.target).value)">
            <option value="hybrid">Hybrid</option>
            <option value="vector">Vector only</option>
            <option value="text">Keywords only</option>
          </select>
        </label>
        <label class="field">
          <span>Results (k)</span>
          <input
            class="rs-input"
            inputmode="numeric"
            [value]="k()"
            (input)="k.set($any($event.target).value)"
          />
        </label>
        <label class="field">
          <span>Score floor (blank: tuned)</span>
          <input
            class="rs-input"
            inputmode="decimal"
            placeholder="0.70"
            [value]="floor()"
            (input)="floor.set($any($event.target).value)"
          />
        </label>
        <label class="rs-check"
          ><input
            type="checkbox"
            [checked]="drafts()"
            (change)="drafts.set($any($event.target).checked)"
          />
          Include drafts</label
        >
        <button
          type="submit"
          rsButton
          variant="primary"
          [loading]="busy()"
          data-testid="kb-debug-run"
        >
          Run
        </button>
      </form>
      @if (error(); as e) {
        <rs-callout tone="danger" [live]="true">{{ e }}</rs-callout>
      }
      @if (res(); as r) {
        <p class="muted" data-testid="kb-debug-summary">
          {{ r.results.length }} kept of {{ r.candidates.length }} candidates · floor
          {{ r.minScore }} · {{ r.timings.totalMs.toFixed(0) }} ms (embed
          {{ r.timings.embedMs.toFixed(0) }}, vector {{ r.timings.vectorMs.toFixed(0) }}, keywords
          {{ r.timings.textMs.toFixed(0) }}) · {{ r.index.model }}
          @if (r.degraded) {
            · <span class="warn">vector search unavailable: keywords only</span>
          }
        </p>
        <div class="table-wrap">
          <table class="table" data-testid="kb-debug-table">
            <caption class="rs-visually-hidden">
              Ranked candidates
            </caption>
            <thead>
              <tr>
                <th scope="col">Passage</th>
                <th scope="col">Vector rank</th>
                <th scope="col">Keyword rank</th>
                <th scope="col">Similarity</th>
                <th scope="col">Keyword score</th>
                <th scope="col">Fused</th>
                <th scope="col">Outcome</th>
              </tr>
            </thead>
            <tbody>
              @for (c of r.candidates; track c.chunkId) {
                <tr [class.kept]="c.kept">
                  <th scope="row">
                    <a
                      [routerLink]="['/knowledge', c.documentId]"
                      [queryParams]="{ chunk: c.chunkId }"
                      >{{ c.title }}</a
                    >
                    @if (c.anchor) {
                      <span class="muted">#{{ c.anchor }}</span>
                    }
                  </th>
                  <td>{{ c.vectorRank ?? '–' }}</td>
                  <td>{{ c.textRank ?? '–' }}</td>
                  <td>{{ c.similarity === null ? '–' : c.similarity.toFixed(3) }}</td>
                  <td>{{ c.textScore === null ? '–' : c.textScore.toFixed(2) }}</td>
                  <td>{{ c.fused.toFixed(4) }}</td>
                  <td>
                    @if (c.kept) {
                      <rs-badge size="sm" tone="success">Kept</rs-badge>
                    } @else {
                      <rs-badge size="sm">Dropped: {{ drop(c.dropReason) }}</rs-badge>
                    }
                  </td>
                </tr>
              } @empty {
                <tr>
                  <td colspan="7" class="muted">
                    No candidates: the AI would answer “no confident answer”.
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </div>
  `,
  styles: `
    .form {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: var(--rs-space-3);
      margin-bottom: var(--rs-space-4);
    }
    .field {
      display: grid;
      gap: var(--rs-space-1);
      min-width: 7rem;
      font: var(--rs-text-body-sm);
    }
    .grow {
      flex: 1 1 18rem;
    }
    .muted {
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    .warn {
      color: var(--rs-warning-fg);
    }
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-lg);
    }
    .table {
      width: 100%;
      border-collapse: collapse;
      font: var(--rs-text-body-sm);
      th,
      td {
        padding: var(--rs-space-2) var(--rs-space-3);
        border-top: 1px solid var(--rs-border);
        text-align: start;
        white-space: nowrap;
      }
      th[scope='row'] {
        white-space: normal;
        font-weight: 500;
      }
      thead th {
        border-top: 0;
        color: var(--rs-text-muted);
        font-weight: 500;
      }
      tr.kept {
        background: var(--rs-success-bg);
      }
      a {
        color: var(--rs-accent-text);
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KbDebugPageComponent {
  private readonly auth = inject(AuthService);
  private readonly api = inject(KbApi);
  protected readonly q = signal('');
  protected readonly mode = signal<KbSearchMode>('hybrid');
  protected readonly k = signal('8');
  protected readonly floor = signal('');
  protected readonly drafts = signal(true);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly res = signal<KbSearchDebugResponse | null>(null);
  protected readonly ws = computed(() => this.auth.activeWorkspace()?.id ?? null);

  protected drop(reason: string | null): string {
    return reason ? (DROP[reason] ?? reason) : '';
  }

  protected async run(event: Event): Promise<void> {
    event.preventDefault();
    const ws = this.ws();
    const q = this.q().trim();
    const k = Number(this.k());
    const floor = this.floor().trim() ? Number(this.floor()) : undefined;
    if (!ws) return;
    if (!q) {
      this.error.set('Type a question.');
      return;
    }
    if (
      !Number.isInteger(k) ||
      k < 1 ||
      k > 50 ||
      (floor !== undefined && (!(floor >= 0) || floor > 1))
    ) {
      this.error.set('k: 1 to 50; score floor: 0 to 1.');
      return;
    }
    this.error.set(null);
    this.busy.set(true);
    try {
      this.res.set(
        await firstValueFrom(
          this.api.debug(ws, {
            q: q.slice(0, KB_LIMITS.queryMax),
            k,
            mode: this.mode(),
            includeDrafts: this.drafts(),
            ...(floor !== undefined ? { minScore: floor } : {}),
          }),
        ),
      );
    } catch (err: unknown) {
      this.error.set(toAppError(err).message);
    } finally {
      this.busy.set(false);
    }
  }
}
