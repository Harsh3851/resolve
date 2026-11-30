import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { AUDIT_ACTIONS, type AuditAction, type AuditLogEntry } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CommitSelectComponent } from '../../ui/forms/commit-select.component';
import { type SelectOption } from '../../ui/forms/select.component';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';

const PAGE_SIZE = 50;

/** "member.role_changed" -> "Member role changed". */
export function actionLabel(action: AuditAction): string {
  const text = action.replace(/[._]/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function actionTone(action: AuditAction): BadgeTone {
  if (/failed|reuse|revoked|removed|deleted|disabled/.test(action)) return 'warning';
  if (action.startsWith('auth.')) return 'info';
  return 'neutral';
}

@Component({
  selector: 'rs-audit-log-page',
  imports: [
    BadgeComponent,
    ButtonDirective,
    CommitSelectComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    PageHeaderComponent,
    SkeletonComponent,
  ],
  templateUrl: './audit-log.page.html',
  styleUrls: ['./settings.shared.scss', './audit-log.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AuditLogPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly toast = inject(ToastService);

  protected readonly actions = AUDIT_ACTIONS;
  protected readonly actionLabel = actionLabel;
  protected readonly actionOptions: readonly SelectOption[] = [
    { value: '', label: 'All actions' },
    ...AUDIT_ACTIONS.map((a) => ({ value: a, label: actionLabel(a) })),
  ];
  protected readonly actionTone = actionTone;
  protected readonly formatDateTime = formatDateTime;

  protected readonly entries = signal<readonly AuditLogEntry[] | null>(null);
  protected readonly nextBefore = signal<string | null>(null);
  protected readonly loadingMore = signal(false);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly filter = signal<AuditAction | ''>('');
  /** Member names by user id, to show people instead of ids. */
  protected readonly names = signal<ReadonlyMap<string, string>>(new Map());

  ngOnInit(): void {
    void this.loadNames();
    void this.reload();
  }

  protected actor(entry: AuditLogEntry): string {
    if (entry.actorType === 'system') return 'Resolve';
    if (entry.actorType === 'anonymous') return 'Signed-out visitor';
    if (!entry.actorId) return entry.actorType === 'api_key' ? 'API key' : 'Unknown';
    const name = this.names().get(entry.actorId);
    if (entry.actorType === 'api_key') return `API key ${entry.actorId.slice(-6)}`;
    return name ?? `User ${entry.actorId.slice(-6)}`;
  }

  protected target(entry: AuditLogEntry): string {
    if (!entry.targetType) return '';
    const type = entry.targetType.replace(/_/g, ' ');
    const name = entry.targetId ? this.names().get(entry.targetId) : undefined;
    return name ? `${type}: ${name}` : type;
  }

  protected setFilter(value: string): void {
    this.filter.set(value as AuditAction | '');
    void this.reload();
  }

  protected async reload(): Promise<void> {
    this.entries.set(null);
    this.nextBefore.set(null);
    await this.fetch(undefined);
  }

  protected async loadMore(): Promise<void> {
    const before = this.nextBefore();
    if (before) await this.fetch(before);
  }

  /** Only the newest request may apply its result (quick filter changes). */
  private fetchSeq = 0;

  private async fetch(before: string | undefined): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    const seq = ++this.fetchSeq;
    if (!before) this.loadError.set(null);
    this.loadingMore.set(before !== undefined);
    try {
      const action = this.filter();
      const page = await firstValueFrom(
        this.api.auditLogs(id, {
          limit: PAGE_SIZE,
          ...(before ? { before } : {}),
          ...(action ? { action } : {}),
        }),
      );
      if (seq !== this.fetchSeq) return;
      this.entries.update((list) => [...(before ? (list ?? []) : []), ...page.entries]);
      this.nextBefore.set(page.nextBefore);
    } catch (err: unknown) {
      if (seq !== this.fetchSeq) return;
      const error = toAppError(err);
      // A failed "load older" keeps what is already shown.
      if (before) this.toast.error('Could not load older entries', { description: error.message });
      else this.loadError.set(error);
    } finally {
      if (seq === this.fetchSeq) this.loadingMore.set(false);
    }
  }

  private async loadNames(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id || !this.auth.can('members.read')) return;
    try {
      const { members } = await firstValueFrom(this.api.members(id));
      this.names.set(new Map(members.map((m) => [m.userId, m.displayName])));
    } catch {
      // Names are a convenience; entries still show ids.
    }
  }
}
