import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  type AnalyticsDay,
  type AnalyticsSettings,
  type AnalyticsSummary,
  TICKET_PRIORITIES,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime, formatRelative } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CommitSelectComponent } from '../../ui/forms/commit-select.component';
import { type SelectOption } from '../../ui/forms/select.component';
import { AnalyticsHbarComponent } from './hbar/analytics-hbar.component';
import { AnalyticsKpisComponent, type Kpi } from './kpis/analytics-kpis.component';
import { VolumeChartComponent } from './volume-chart/volume-chart.component';
import { AiChatAnalyticsCardComponent } from './ai-chat-analytics-card.component';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { MenuComponent, type MenuItem } from '../../ui/menu/menu.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { PRIORITY_STYLES } from '../../ui/badge/ticket-states';
import { AnalyticsApi, type CsvExport, type DayRange } from './data/analytics-api';
import {
  displayDay,
  formatRate,
  formatSeconds,
  lastComputed,
  localToday,
  presetRange,
  rangeLength,
  rangeProblem,
  volumeBuckets,
} from './data/analytics-view';

type Preset = '7' | '30' | '90' | 'custom';

/** Browsers still list some zones under their old names (Chrome: Asia/Calcutta). */
const MODERN_ZONE_NAMES: Readonly<Record<string, string>> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
};

/** IANA zones offered for reporting: the browser's list under current names, UTC first. */
export function timeZones(current?: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const listed = intl.supportedValuesOf?.('timeZone') ?? ['Asia/Kolkata', 'Europe/London'];
  const zones = new Set(listed.map((z) => MODERN_ZONE_NAMES[z] ?? z));
  if (current) zones.add(current);
  zones.delete('UTC');
  return ['UTC', ...[...zones].sort()];
}

/**
 * Analytics (every role reads; owners and admins also change the reporting settings): KPIs,
 * ticket volume by channel, SLA attainment, AI draft outcomes, CSAT, priorities and AI chat
 * answers (confirmed and assumed resolutions apart, handovers by reason) over a date range of
 * the workspace's own daily rollups, with CSV exports. Days are counted in the workspace's
 * reporting time zone.
 */
@Component({
  selector: 'rs-analytics-page',
  imports: [
    AiChatAnalyticsCardComponent,
    AnalyticsHbarComponent,
    AnalyticsKpisComponent,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    CommitSelectComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    MenuComponent,
    PageHeaderComponent,
    SkeletonComponent,
    VolumeChartComponent,
  ],
  templateUrl: './analytics.page.html',
  styleUrl: './analytics.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AnalyticsPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(AnalyticsApi);
  private readonly toast = inject(ToastService);

  protected readonly priorities = TICKET_PRIORITIES;
  protected readonly priorityStyles = PRIORITY_STYLES;
  protected readonly displayDay = displayDay;
  protected readonly formatRelative = formatRelative;
  protected readonly formatDateTime = formatDateTime;
  protected readonly formatRate = formatRate;
  protected readonly formatSeconds = formatSeconds;
  protected readonly zoneOptions = computed<readonly SelectOption[]>(() =>
    timeZones(this.settings()?.timezone).map((z) => ({ value: z, label: z })),
  );
  protected readonly exportItems: MenuItem<CsvExport>[] = [
    { id: 'days', label: 'Daily totals (CSV)', icon: 'chart-column' },
    { id: 'csat', label: 'CSAT responses (CSV)', icon: 'face-smile' },
  ];

  protected readonly settings = signal<AnalyticsSettings | null>(null);
  protected readonly preset = signal<Preset>('30');
  protected readonly customFrom = signal('');
  protected readonly customTo = signal('');
  protected readonly customError = signal<string | null>(null);
  protected readonly range = signal<DayRange | null>(null);

  protected readonly summary = signal<AnalyticsSummary | null>(null);
  protected readonly days = signal<readonly AnalyticsDay[]>([]);
  protected readonly loading = signal(true);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly exporting = signal(false);
  protected readonly savingSettings = signal<string | null>(null);
  protected readonly rebuilding = signal(false);

  protected readonly canManage = computed(() => {
    this.auth.role();
    return this.auth.can('workspace.update');
  });
  protected readonly timezone = computed(() => this.settings()?.timezone ?? 'UTC');
  /** "01-11-2026 to 30-11-2026" for panels that name the range. */
  protected readonly rangeLabel = computed(() => {
    const r = this.range();
    return r ? `${displayDay(r.from)} to ${displayDay(r.to)}` : null;
  });
  protected readonly updatedAt = computed(() => lastComputed(this.days()));
  protected readonly empty = computed(() => {
    const s = this.summary();
    return !!s && this.days().length === 0 && s.created === 0;
  });

  protected readonly buckets = computed(() => {
    const r = this.range();
    return r ? volumeBuckets(this.days(), r) : [];
  });
  protected readonly weekly = computed(() => {
    const r = this.range();
    return !!r && rangeLength(r) > 92;
  });

  protected readonly kpis = computed<readonly Kpi[]>(() => {
    const s = this.summary();
    if (!s) return [];
    const resolved = s.resolution.count;
    return [
      {
        id: 'created',
        label: 'Tickets created',
        icon: 'ticket',
        value: s.created.toLocaleString('en-IN'),
        detail: `${s.backlogEnd.toLocaleString('en-IN')} open or pending at the end`,
      },
      {
        id: 'first-response',
        label: 'First response',
        icon: 'clock',
        value: formatSeconds(s.firstResponse.medianSec),
        detail:
          s.firstResponse.count > 0
            ? `Median · p90 ${formatSeconds(s.firstResponse.p90Sec)}`
            : 'Median time to the first reply',
      },
      {
        id: 'resolution',
        label: 'Resolution time',
        icon: 'circle-check',
        value: formatSeconds(s.resolution.medianSec),
        detail:
          resolved > 0
            ? `Median of ${resolved.toLocaleString('en-IN')} resolved · p90 ${formatSeconds(s.resolution.p90Sec)}`
            : 'Median time to resolved',
      },
      {
        id: 'sla',
        label: 'SLA met',
        icon: 'timer',
        value: formatRate(s.slaAttainment.firstResponse),
        detail:
          s.slaAttainment.firstResponse === null && s.slaAttainment.resolution === null
            ? 'No SLA data yet: no ticket in this range had an SLA target'
            : `First responses on time; resolutions ${formatRate(s.slaAttainment.resolution)} · ${s.slaAttainment.breaches} ${s.slaAttainment.breaches === 1 ? 'breach' : 'breaches'}`,
      },
      {
        id: 'ai',
        label: 'AI-handled share',
        icon: 'sparkles',
        value: formatRate(s.aiHandledShare),
        detail:
          s.triageOverrideRate === null
            ? 'Resolved with only unedited AI drafts'
            : `Triage changed by a person: ${formatRate(s.triageOverrideRate)}`,
      },
      {
        id: 'csat',
        label: 'CSAT',
        icon: 'gauge',
        value: s.csat.average === null ? '–' : `${s.csat.average.toFixed(1)} / 5`,
        detail: `${s.csat.responses.toLocaleString('en-IN')} ${s.csat.responses === 1 ? 'rating' : 'ratings'}`,
      },
    ];
  });

  protected readonly draftTotal = computed(() => {
    const d = this.summary()?.drafts;
    return d ? d.accepted + d.edited + d.rejected : 0;
  });
  protected readonly csatMax = computed(() =>
    Math.max(1, ...(this.summary()?.csat.distribution ?? [0])),
  );
  protected readonly priorityMax = computed(() => {
    const s = this.summary();
    return Math.max(1, ...this.priorities.map((p) => s?.createdByPriority[p] ?? 0));
  });

  ngOnInit(): void {
    void this.start();
  }

  private ws(): string | null {
    return this.auth.activeWorkspace()?.id ?? null;
  }

  private async start(): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    this.loading.set(true);
    this.loadError.set(null);
    try {
      this.settings.set(await firstValueFrom(this.api.settings(ws)));
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
      this.loading.set(false);
      return;
    }
    this.range.set(presetRange(30, this.timezone()));
    await this.load();
  }

  private seq = 0;

  protected async load(): Promise<void> {
    const ws = this.ws();
    const range = this.range();
    if (!ws) return;
    if (!range) {
      await this.start();
      return;
    }
    const seq = ++this.seq;
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const [summary, days] = await Promise.all([
        firstValueFrom(this.api.summary(ws, range)),
        this.api.allDays(ws, range),
      ]);
      if (seq !== this.seq) return;
      this.summary.set(summary);
      this.days.set(days);
    } catch (err: unknown) {
      if (seq === this.seq) this.loadError.set(toAppError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  protected choose(preset: Preset): void {
    this.preset.set(preset);
    this.customError.set(null);
    if (preset === 'custom') {
      const r = this.range();
      if (r) {
        this.customFrom.set(r.from);
        this.customTo.set(r.to);
      }
      return;
    }
    this.range.set(presetRange(Number(preset), this.timezone()));
    void this.load();
  }

  protected applyCustom(event: Event): void {
    event.preventDefault();
    const range = { from: this.customFrom(), to: this.customTo() };
    const problem = rangeProblem(range, this.today());
    this.customError.set(problem);
    if (problem) return;
    this.range.set(range);
    void this.load();
  }

  protected async exportCsv(kind: CsvExport): Promise<void> {
    const ws = this.ws();
    const range = this.range();
    if (!ws || !range) return;
    this.exporting.set(true);
    try {
      await this.api.download(ws, kind, range);
    } catch (err: unknown) {
      this.toast.error('Export failed', { description: toAppError(err).message });
    } finally {
      this.exporting.set(false);
    }
  }

  protected async saveTimezone(timezone: string): Promise<void> {
    const ws = this.ws();
    const before = this.settings();
    if (!ws || !before || timezone === before.timezone) return;
    this.savingSettings.set('timezone');
    try {
      this.settings.set(await firstValueFrom(this.api.updateSettings(ws, { timezone })));
      this.toast.success('Reporting time zone changed', {
        description:
          'The last 90 days are being recounted in the new zone; reload in a few minutes.',
      });
      if (this.preset() !== 'custom') this.range.set(presetRange(Number(this.preset()), timezone));
      await this.load();
    } catch (err: unknown) {
      this.settings.set({ ...before });
      this.toast.error('Time zone not changed', { description: toAppError(err).message });
    } finally {
      this.savingSettings.set(null);
    }
  }

  /**
   * The checkbox flips before the server answers. On a refusal the bound value has not
   * changed, so the binding would not move the control back; reset the element itself.
   */
  protected async saveCsat(box: HTMLInputElement): Promise<void> {
    const ws = this.ws();
    const before = this.settings();
    const csatEnabled = box.checked;
    if (!ws || !before) {
      box.checked = before?.csatEnabled ?? !csatEnabled;
      return;
    }
    this.savingSettings.set('csat');
    try {
      this.settings.set(await firstValueFrom(this.api.updateSettings(ws, { csatEnabled })));
      this.toast.success(csatEnabled ? 'Satisfaction surveys on' : 'Satisfaction surveys off');
    } catch (err: unknown) {
      this.settings.set({ ...before });
      box.checked = before.csatEnabled;
      this.toast.error('Not saved', { description: toAppError(err).message });
    } finally {
      this.savingSettings.set(null);
    }
  }

  protected async rebuild(): Promise<void> {
    const ws = this.ws();
    const range = this.range();
    if (!ws || !range) return;
    this.rebuilding.set(true);
    try {
      await firstValueFrom(this.api.rebuild(ws, range));
      this.toast.success('Recount started', {
        description: 'The numbers for this range are recomputed in the background.',
      });
    } catch (err: unknown) {
      this.toast.error('Recount not started', { description: toAppError(err).message });
    } finally {
      this.rebuilding.set(false);
    }
  }

  /** Today in the reporting zone, read on use (a memo would go stale after midnight). */
  protected today(): string {
    return localToday(this.timezone());
  }

  /** Height of a bar segment as a share of the axis maximum. */
  protected pct(value: number, max: number): number {
    return max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  }
}
