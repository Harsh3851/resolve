import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { type SlaPolicy, type TicketPriority } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { PriorityBadgeComponent } from '../../ui/badge/state-badges.component';
import { PRIORITY_STYLES, TICKET_PRIORITIES } from '../../ui/badge/ticket-states';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { TicketApi } from '../tickets/data/ticket-api';
import { formatDuration } from '../tickets/data/sla';

type Unit = 'minutes' | 'hours' | 'days';
const UNIT_MINUTES: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };
const MAX_MINUTES = 525_600;

interface Target {
  readonly value: string;
  readonly unit: Unit;
}

interface Row {
  readonly priority: TicketPriority;
  readonly policy: SlaPolicy | null;
  readonly first: Target;
  readonly resolution: Target;
  readonly error: string | null;
  readonly saving: boolean;
}

/** Largest unit that represents the minutes exactly (90 -> 90 minutes, 120 -> 2 hours). */
function toTarget(minutes: number | null, fallback: Target): Target {
  if (minutes === null) return fallback;
  if (minutes % 1440 === 0) return { value: String(minutes / 1440), unit: 'days' };
  if (minutes % 60 === 0) return { value: String(minutes / 60), unit: 'hours' };
  return { value: String(minutes), unit: 'minutes' };
}

function toMinutes(target: Target): number | null {
  if (!/^\d{1,6}$/.test(target.value.trim())) return null;
  const minutes = Number(target.value) * UNIT_MINUTES[target.unit];
  return minutes >= 1 && minutes <= MAX_MINUTES ? minutes : null;
}

const DEFAULTS: Record<TicketPriority, [Target, Target]> = {
  urgent: [
    { value: '1', unit: 'hours' },
    { value: '4', unit: 'hours' },
  ],
  high: [
    { value: '4', unit: 'hours' },
    { value: '1', unit: 'days' },
  ],
  normal: [
    { value: '8', unit: 'hours' },
    { value: '3', unit: 'days' },
  ],
  low: [
    { value: '1', unit: 'days' },
    { value: '7', unit: 'days' },
  ],
};

/**
 * SLA targets per priority. Everyone who can read the workspace sees them (agents work to
 * them); only admins and owners (`sla.manage`) can change them. A priority without a policy
 * runs no timers. Changes apply to tickets created or re-prioritised afterwards.
 */
@Component({
  selector: 'rs-sla-policies-page',
  imports: [
    ButtonDirective,
    CalloutComponent,
    ErrorStateComponent,
    PageHeaderComponent,
    PriorityBadgeComponent,
    SkeletonComponent,
  ],
  templateUrl: './sla-policies.page.html',
  styleUrls: ['./settings.shared.scss', './sla-policies.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SlaPoliciesPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(TicketApi);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);

  protected readonly formatDate = formatDate;
  protected readonly formatDuration = formatDuration;
  protected readonly styles = PRIORITY_STYLES;
  protected readonly units: readonly Unit[] = ['minutes', 'hours', 'days'];
  protected readonly fields = ['first', 'resolution'] as const;

  protected readonly rows = signal<readonly Row[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly canManage = computed(() => {
    this.auth.role();
    return this.auth.can('sla.manage');
  });

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return;
    this.loadError.set(null);
    try {
      const { policies } = await firstValueFrom(this.api.slaPolicies(ws));
      this.rows.set(
        TICKET_PRIORITIES.map((priority) => {
          const policy = policies.find((p) => p.priority === priority) ?? null;
          const [first, resolution] = DEFAULTS[priority];
          return {
            priority,
            policy,
            first: toTarget(policy?.firstResponseMins ?? null, first),
            resolution: toTarget(policy?.resolutionMins ?? null, resolution),
            error: null,
            saving: false,
          };
        }),
      );
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  private patch(priority: TicketPriority, changes: Partial<Row>): void {
    this.rows.update(
      (rows) => rows?.map((r) => (r.priority === priority ? { ...r, ...changes } : r)) ?? null,
    );
  }

  protected edit(row: Row, field: 'first' | 'resolution', key: keyof Target, value: string): void {
    this.patch(row.priority, { [field]: { ...row[field], [key]: value }, error: null });
  }

  protected async save(row: Row): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return;
    const firstResponseMins = toMinutes(row.first);
    const resolutionMins = toMinutes(row.resolution);
    if (firstResponseMins === null || resolutionMins === null) {
      this.patch(row.priority, { error: 'Enter whole numbers between 1 minute and 365 days.' });
      return;
    }
    if (resolutionMins < firstResponseMins) {
      this.patch(row.priority, {
        error: 'The resolution target cannot be shorter than the first-response target.',
      });
      return;
    }
    this.patch(row.priority, { saving: true, error: null });
    try {
      const policy = await firstValueFrom(
        this.api.upsertSlaPolicy(ws, row.priority, { firstResponseMins, resolutionMins }),
      );
      this.patch(row.priority, { policy, saving: false });
      this.toast.success(`${PRIORITY_STYLES[row.priority].label} targets saved`, {
        description: 'They apply to tickets created or re-prioritised from now on.',
      });
    } catch (err: unknown) {
      this.patch(row.priority, { saving: false, error: toAppError(err).message });
    }
  }

  protected async remove(row: Row): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws || !row.policy) return;
    const label = PRIORITY_STYLES[row.priority].label;
    const ok = await this.confirm.ask({
      title: `Remove the ${label} SLA?`,
      message: `${label} tickets created from now on run no SLA timers.`,
      confirmLabel: 'Remove targets',
      tone: 'danger',
    });
    if (!ok) return;
    this.patch(row.priority, { saving: true, error: null });
    try {
      await firstValueFrom(this.api.deleteSlaPolicy(ws, row.priority));
      this.patch(row.priority, { policy: null, saving: false });
      this.toast.success(`${label} SLA removed`);
    } catch (err: unknown) {
      this.patch(row.priority, { saving: false, error: toAppError(err).message });
    }
  }
}
