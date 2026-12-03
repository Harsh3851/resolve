import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { type StorageTier, type WorkspaceStorage } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { formatBytes } from '../knowledge/data/kb-ui';

export const TIER_TEXT: Record<StorageTier, string> = {
  demo: 'Demo workspace: a small allowance for the length of the demo.',
  unverified:
    'Small allowance while the owner’s email address is unconfirmed. Confirming it raises the allowance.',
  verified: 'Full allowance for a workspace whose owner has confirmed their email address.',
};

/** Share of an allowance in use, 0-100 (a zero allowance counts as full). */
export function usedPercent(used: number, quota: number): number {
  if (quota <= 0) return 100;
  return Math.min(100, Math.round((used / quota) * 100));
}

export function meterTone(percent: number): 'ok' | 'warn' | 'full' {
  return percent >= 100 ? 'full' : percent >= 80 ? 'warn' : 'ok';
}

const PLATFORM: Record<
  WorkspaceStorage['platform']['state'],
  { label: string; tone: BadgeTone; text: string }
> = {
  normal: {
    label: 'Normal',
    tone: 'success',
    text: 'Every workspace can store new content within its allowance.',
  },
  restricted: {
    label: 'Restricted',
    tone: 'warning',
    text: 'Resolve is close to its storage limit. Only workspaces with a confirmed owner can store new content, and new workspaces and sign-ups are paused.',
  },
  read_only: {
    label: 'Read-only',
    tone: 'danger',
    text: 'Resolve is out of storage for now. Nothing new can be stored until space is freed; reading, signing in and replies already queued keep working.',
  },
};

interface Meter {
  readonly id: string;
  readonly label: string;
  readonly used: number;
  readonly quota: number;
  readonly percent: number;
  readonly tone: 'ok' | 'warn' | 'full';
}

function meter(id: string, label: string, used: number, quota: number): Meter {
  const percent = usedPercent(used, quota);
  return { id, label, used, quota, percent, tone: meterTone(percent) };
}

/**
 * Storage panel of Settings > Workspace (owners and admins): what this workspace holds against
 * its allowance, the owner's account-wide allowance (shown to that owner only), what can still
 * be stored now and the coarse platform state. 503 means storage accounting is off here.
 */
@Component({
  selector: 'rs-workspace-storage',
  imports: [BadgeComponent, CalloutComponent, ErrorStateComponent, SkeletonComponent],
  template: `
    <section class="section" aria-labelledby="storage-title" data-testid="workspace-storage">
      <div class="section-head">
        <div>
          <h2 id="storage-title">Storage</h2>
          <p>Tickets, messages, knowledge documents and AI records count towards the allowance.</p>
        </div>
        @if (data()) {
          <rs-badge [tone]="platform().tone" [dot]="true" data-testid="storage-platform">
            Platform: {{ platform().label }}
          </rs-badge>
        }
      </div>
      <div class="section-body">
        @let e = error();
        @let d = data();
        @if (unavailable()) {
          <rs-callout tone="neutral" icon="cloud-off" data-testid="storage-unavailable">
            Storage usage is not available on this server right now. Saving content works as normal
            within the allowance.
          </rs-callout>
        } @else if (e) {
          <rs-error-state [error]="e" heading="Could not load storage usage" (retry)="load()" />
        } @else if (d) {
          @if (!d.platform.writesAllowed) {
            <rs-callout
              class="below"
              [tone]="d.platform.state === 'read_only' ? 'danger' : 'warning'"
              heading="New content cannot be stored right now"
              data-testid="storage-blocked"
            >
              {{ platform().text }}
              @if (d.platform.state === 'restricted' && d.workspace.tier !== 'verified') {
                Confirm the owner’s email address to keep storing content.
              }
            </rs-callout>
          } @else if (d.availableBytes === 0) {
            <rs-callout
              class="below"
              tone="danger"
              heading="The storage allowance is used up"
              data-testid="storage-full"
            >
              New tickets, replies and documents are refused until space is freed. Delete documents
              you no longer need; freed space is given back within a day.
            </rs-callout>
          }
          <div class="meters">
            @for (m of meters(); track m.id) {
              <div class="meter-block" [attr.data-testid]="'storage-' + m.id">
                <div class="meter-head">
                  <span class="meter-label" [id]="'storage-label-' + m.id">{{ m.label }}</span>
                  <span class="meter-value"
                    >{{ bytes(m.used) }} of {{ bytes(m.quota) }} · {{ m.percent }}%</span
                  >
                </div>
                <div
                  class="meter"
                  role="meter"
                  [attr.aria-labelledby]="'storage-label-' + m.id"
                  [attr.aria-valuenow]="m.percent"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  [attr.aria-valuetext]="
                    bytes(m.used) + ' of ' + bytes(m.quota) + ' used, ' + m.percent + ' percent'
                  "
                >
                  <span class="fill" [attr.data-tone]="m.tone" [style.width.%]="m.percent"></span>
                </div>
              </div>
            }
          </div>
          <dl class="facts">
            <div>
              <dt>Available now</dt>
              <dd data-testid="storage-available">{{ bytes(d.availableBytes) }}</dd>
            </div>
            <div>
              <dt>Allowance</dt>
              <dd>{{ tierText[d.workspace.tier] }}</dd>
            </div>
            @if (d.owner; as o) {
              <div>
                <dt>Your account</dt>
                <dd>
                  Shared by the {{ o.workspaces }}
                  {{ o.workspaces === 1 ? 'workspace' : 'workspaces' }} you own; this workspace can
                  use whichever is smaller of its own and your account’s remaining space.
                </dd>
              </div>
            }
            <div>
              <dt>Platform</dt>
              <dd>{{ platform().text }}</dd>
            </div>
          </dl>
          <p class="muted">
            @if (d.reconciledAt) {
              Recounted from the stored data on {{ formatDateTime(d.reconciledAt) }}; new content is
              counted as it is saved.
            } @else {
              Counted as content is saved; the daily recount has not run yet.
            }
          </p>
        } @else {
          <div aria-busy="true">
            <rs-skeleton [lines]="3" />
            <span class="rs-visually-hidden" role="status">Loading storage usage</span>
          </div>
        }
      </div>
    </section>
  `,
  styleUrl: './settings.shared.scss',
  styles: `
    :host {
      display: block;
    }
    .below {
      display: block;
      margin-bottom: var(--rs-space-4);
    }
    .meters {
      display: grid;
      gap: var(--rs-space-4);
    }
    .meter-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: var(--rs-space-1) var(--rs-space-3);
      margin-bottom: var(--rs-space-1-5);
    }
    .meter-label {
      font: var(--rs-text-body-strong);
    }
    .meter-value {
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
      font-variant-numeric: tabular-nums;
    }
    .meter {
      height: 0.5rem;
      overflow: hidden;
      border-radius: var(--rs-radius-full);
      background: var(--rs-surface-sunken);
      box-shadow: inset 0 0 0 1px var(--rs-border);
    }
    .fill {
      display: block;
      height: 100%;
      border-radius: inherit;
      background: var(--rs-accent);

      &[data-tone='warn'] {
        background: var(--rs-warning-solid);
      }

      &[data-tone='full'] {
        background: var(--rs-danger-solid);
      }
    }
    .facts {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
      gap: var(--rs-space-3) var(--rs-space-5);
      margin: var(--rs-space-5) 0 var(--rs-space-3);

      dt {
        font: var(--rs-text-body-strong);
      }

      dd {
        margin: var(--rs-space-0-5) 0 0;
        color: var(--rs-text-muted);
        font: var(--rs-text-body-sm);
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceStorageComponent implements OnInit {
  private readonly api = inject(WorkspaceApi);

  readonly workspaceId = input.required<string>();

  protected readonly formatDateTime = formatDateTime;
  protected readonly bytes = formatBytes;
  protected readonly tierText = TIER_TEXT;

  protected readonly data = signal<WorkspaceStorage | null>(null);
  protected readonly error = signal<AppError | null>(null);
  protected readonly unavailable = signal(false);

  protected readonly platform = computed(() => PLATFORM[this.data()?.platform.state ?? 'normal']);
  protected readonly meters = computed<readonly Meter[]>(() => {
    const d = this.data();
    if (!d) return [];
    const list = [
      meter('workspace', 'This workspace', d.workspace.usedBytes, d.workspace.quotaBytes),
    ];
    if (d.owner) {
      list.push(
        meter(
          'owner',
          'Your account (all workspaces you own)',
          d.owner.usedBytes,
          d.owner.quotaBytes,
        ),
      );
    }
    return list;
  });

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    this.error.set(null);
    this.unavailable.set(false);
    try {
      this.data.set(await firstValueFrom(this.api.storage(this.workspaceId())));
    } catch (err: unknown) {
      const e = toAppError(err);
      // 503: storage accounting is switched off on this server (not an error to retry).
      if (e.status === 503) this.unavailable.set(true);
      else this.error.set(e);
    }
  }
}
