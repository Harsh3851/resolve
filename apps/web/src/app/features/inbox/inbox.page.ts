import { LiveAnnouncer } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  type BulkAction,
  type Ticket,
  type TicketPriority,
  type TicketStatus,
} from '@resolve/shared';
import { EMPTY, firstValueFrom, map, switchMap } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime, formatRelative } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { NetworkStatusService } from '../../core/network/network-status.service';
import { ShortcutPreferencesService } from '../../core/shortcuts/shortcut-preferences.service';
import { PreferenceStore } from '../../core/storage/preference-store';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import { BadgeComponent } from '../../ui/badge/badge.component';
import {
  PriorityBadgeComponent,
  SlaBadgeComponent,
  StatusBadgeComponent,
} from '../../ui/badge/state-badges.component';
import { PRIORITY_STYLES, STATUS_STYLES, TICKET_PRIORITIES } from '../../ui/badge/ticket-states';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import { type MenuItem, MenuComponent } from '../../ui/menu/menu.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { LiveIndicatorComponent } from '../tickets/live-indicator.component';
import {
  type LoadedPage,
  PatchSet,
  type TicketChanges,
  appendPage,
  removeTickets,
  upsertTicket,
} from '../tickets/data/live-list';
import { MembersDirectory } from '../tickets/data/members-directory';
import { SlaClock, slaSummary } from '../tickets/data/sla';
import { TicketApi } from '../tickets/data/ticket-api';
import {
  BUILT_IN_VIEWS,
  DEFAULT_FILTER,
  type TicketFilter,
  type TicketView,
  filterFromParams,
  filterToParams,
  filterToQuery,
  sameFilter,
} from '../tickets/data/ticket-filters';
import { type LiveEvent, WorkspaceEvents } from '../tickets/data/workspace-events';
import { CHANNEL_LABELS, InboxFiltersComponent } from './inbox-filters.component';

const PAGE_SIZE = 25;
/** If no server version arrives this long after a bulk change (stream down), refetch. */
const SETTLE_FALLBACK_MS = 8_000;
const VIEW_MODE_KEY = 'rs.inbox.mode';

type BulkId =
  | `status:${TicketStatus}`
  | `priority:${TicketPriority}`
  | 'assign:me'
  | 'assign:none'
  | 'tag:add'
  | 'tag:remove';

interface StoredView {
  readonly id: string;
  readonly name: string;
  readonly params: Record<string, string | null>;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable ||
    !!target.closest('summary, [role="menu"], .cdk-overlay-container')
  );
}

/**
 * The live ticket queue: filters and search in the URL, saved views, cursor pagination,
 * multi-select bulk actions with optimistic updates, keyboard navigation (j/k, x, e, a,
 * Enter) and realtime inserts/updates from the workspace stream.
 */
@Component({
  selector: 'rs-inbox-page',
  imports: [
    RouterLink,
    AvatarComponent,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    InboxFiltersComponent,
    KbdComponent,
    LiveIndicatorComponent,
    MenuComponent,
    PriorityBadgeComponent,
    SkeletonComponent,
    SlaBadgeComponent,
    StatusBadgeComponent,
  ],
  templateUrl: './inbox.page.html',
  styleUrl: './inbox.page.scss',
  host: { '(document:keydown)': 'onKeydown($event)' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxPageComponent {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(TicketApi);
  private readonly live = inject(WorkspaceEvents);
  protected readonly directory = inject(MembersDirectory);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly toast = inject(ToastService);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly store = inject(PreferenceStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly singleKey = inject(ShortcutPreferencesService).singleKeyEnabled;
  protected readonly online = inject(NetworkStatusService).online;
  protected readonly clock = inject(SlaClock).now;
  protected readonly liveState = this.live.state;

  protected readonly formatRelative = formatRelative;
  protected readonly formatDateTime = formatDateTime;
  protected readonly channelLabels = CHANNEL_LABELS;
  protected readonly statuses = STATUS_STYLES;

  protected readonly workspaceId = computed(() => this.auth.activeWorkspace()?.id ?? null);
  protected readonly meId = computed(() => this.auth.user()?.id ?? null);
  protected readonly canUpdate = computed(() => {
    this.auth.role();
    return this.auth.can('tickets.update');
  });
  protected readonly canAssign = computed(() => {
    this.auth.role();
    return this.auth.can('tickets.assign');
  });

  protected readonly filter = toSignal(
    this.route.queryParamMap.pipe(
      map((p) => filterFromParams(Object.fromEntries(p.keys.map((k) => [k, p.get(k)])))),
    ),
    { initialValue: DEFAULT_FILTER },
  );

  protected readonly page = signal<LoadedPage | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly refreshing = signal(false);
  protected readonly loadingMore = signal(false);
  private readonly patches = signal(new PatchSet());
  protected readonly selected = signal<ReadonlySet<string>>(new Set());
  protected readonly focusIndex = signal(0);
  protected readonly fresh = signal<ReadonlySet<string>>(new Set());
  protected readonly bulkBusy = signal(false);
  protected readonly bulkTag = signal<'add' | 'remove' | null>(null);
  protected readonly bulkTagValue = signal('');
  protected readonly mode = signal<'list' | 'board'>(
    this.store.get(VIEW_MODE_KEY) === 'board' ? 'board' : 'list',
  );
  private readonly customViews = signal<readonly StoredView[]>([]);

  protected readonly tickets = computed(() => {
    const set = this.patches();
    return (this.page()?.tickets ?? []).map((t) => set.apply(t));
  });

  protected readonly views = computed<readonly TicketView[]>(() => [
    ...BUILT_IN_VIEWS,
    ...this.customViews().map((v) => ({
      id: v.id,
      name: v.name,
      filter: filterFromParams(v.params),
      builtIn: false,
    })),
  ]);

  protected readonly activeView = computed(
    () => this.views().find((v) => sameFilter(v.filter, this.filter())) ?? null,
  );

  protected readonly heading = computed(() => this.activeView()?.name ?? 'Filtered tickets');

  protected readonly selectedTickets = computed(() =>
    this.tickets().filter((t) => this.selected().has(t.id)),
  );
  protected readonly allSelected = computed(
    () => this.tickets().length > 0 && this.selectedTickets().length === this.tickets().length,
  );

  /** Board columns: the filtered statuses, or all four. */
  protected readonly columns = computed(() => {
    const statuses = this.filter().statuses.length
      ? this.filter().statuses
      : (['open', 'pending', 'resolved', 'closed'] as const);
    return statuses.map((status) => ({
      status,
      label: STATUS_STYLES[status].label,
      tickets: this.tickets().filter((t) => t.status === status),
    }));
  });

  protected readonly bulkItems = computed<readonly MenuItem<BulkId>[]>(() => {
    const items: MenuItem<BulkId>[] = [
      { id: 'status:open', label: 'Mark open', icon: 'circle-dot' },
      { id: 'status:pending', label: 'Mark pending', icon: 'circle-dashed' },
      { id: 'status:resolved', label: 'Resolve', icon: 'circle-check' },
      { id: 'status:closed', label: 'Close', icon: 'archive' },
      ...TICKET_PRIORITIES.map((p) => ({
        id: `priority:${p}` as BulkId,
        label: `Priority: ${PRIORITY_STYLES[p].label}`,
        icon: PRIORITY_STYLES[p].icon,
      })),
      { id: 'tag:add', label: 'Add tag…', icon: 'tag' },
      { id: 'tag:remove', label: 'Remove tag…', icon: 'tag' },
    ];
    if (this.canAssign()) {
      items.push(
        { id: 'assign:me', label: 'Assign to me', icon: 'user' },
        { id: 'assign:none', label: 'Unassign', icon: 'users' },
      );
    }
    return items;
  });

  protected readonly isEmptyWorkspace = computed(
    () =>
      sameFilter(this.filter(), DEFAULT_FILTER) &&
      this.page()?.tickets.length === 0 &&
      this.page()?.nextCursor === null,
  );

  private loadSeq = 0;
  private freshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastAnnounce = 0;

  constructor() {
    // Load (and reload) for every filter or workspace change.
    effect(() => {
      const id = this.workspaceId();
      const filter = this.filter();
      untracked(() => {
        if (!id) return;
        this.selected.set(new Set());
        this.focusIndex.set(0);
        void this.directory.load(id);
        this.loadCustomViews(id);
        void this.load(id, filter, false);
      });
    });

    toObservable(this.workspaceId)
      .pipe(
        switchMap((id) => (id ? this.live.events(id) : EMPTY)),
        takeUntilDestroyed(),
      )
      .subscribe((event) => {
        this.onLiveEvent(event);
      });

    this.destroyRef.onDestroy(() => {
      for (const t of this.freshTimers.values()) clearTimeout(t);
    });
  }

  protected async load(workspaceId: string, filter: TicketFilter, quiet: boolean): Promise<void> {
    const seq = ++this.loadSeq;
    this.loadError.set(null);
    if (quiet) this.refreshing.set(true);
    else this.page.set(null);
    try {
      const res = await firstValueFrom(
        this.api.list(workspaceId, { ...filterToQuery(filter), limit: String(PAGE_SIZE) }),
      );
      if (seq !== this.loadSeq) return;
      this.page.set({ tickets: res.tickets, nextCursor: res.nextCursor });
      this.clampFocus();
    } catch (err: unknown) {
      if (seq !== this.loadSeq) return;
      const error = toAppError(err);
      // A quiet refresh keeps the rows on screen and only says it failed.
      if (quiet && this.page()) {
        this.toast.error('Could not refresh the inbox', { description: error.message });
      } else {
        this.loadError.set(error);
      }
    } finally {
      if (seq === this.loadSeq) this.refreshing.set(false);
    }
  }

  protected reload(): void {
    const id = this.workspaceId();
    if (id) void this.load(id, this.filter(), !!this.page());
  }

  protected async loadMore(): Promise<void> {
    const id = this.workspaceId();
    const current = this.page();
    if (!id || !current?.nextCursor || this.loadingMore()) return;
    const seq = this.loadSeq;
    this.loadingMore.set(true);
    try {
      const res = await firstValueFrom(
        this.api.list(id, {
          ...filterToQuery(this.filter()),
          limit: String(PAGE_SIZE),
          cursor: current.nextCursor,
        }),
      );
      if (seq !== this.loadSeq) return;
      this.page.update((p) => (p ? appendPage(p, res) : p));
    } catch (err: unknown) {
      this.toast.error('Could not load more tickets', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  // ------------------------------------------------------------------ live updates

  private onLiveEvent(event: LiveEvent): void {
    if (event.kind === 'reset') {
      this.reload();
      return;
    }
    switch (event.type) {
      case 'ticket.created':
      case 'ticket.updated':
        this.applyServer(
          event.data.ticket,
          event.type === 'ticket.created' && event.actor.id !== this.meId(),
        );
        break;
      case 'ticket.merged':
        this.page.update((p) => (p ? removeTickets(p, event.data.sourceIds) : p));
        break;
      case 'sla.breached': {
        const ticket = this.page()?.tickets.find((t) => t.id === event.data.ticketId);
        if (!ticket) break;
        const at = new Date().toISOString();
        this.applyServer({
          ...ticket,
          sla: {
            ...ticket.sla,
            breached: true,
            ...(event.data.kind === 'first_response'
              ? { firstResponseBreachedAt: ticket.sla.firstResponseBreachedAt ?? at }
              : { resolutionBreachedAt: ticket.sla.resolutionBreachedAt ?? at }),
          },
        });
        break;
      }
      default:
        break;
    }
  }

  private applyServer(ticket: Ticket, announce = false): void {
    const current = this.page();
    if (!current) return;
    const { page, outcome } = upsertTicket(current, ticket, this.filter(), this.meId());
    this.patches.update((set) => set.observe(ticket));
    if (outcome === 'ignored') return;
    const focusedId = this.tickets()[this.focusIndex()]?.id;
    this.page.set(page);
    if (outcome === 'removed') {
      this.selected.update((s) => {
        if (!s.has(ticket.id)) return s;
        const next = new Set(s);
        next.delete(ticket.id);
        return next;
      });
    }
    // Keep the keyboard cursor on the same ticket when rows move around it.
    const index = focusedId ? page.tickets.findIndex((t) => t.id === focusedId) : -1;
    if (index >= 0) this.focusIndex.set(index);
    this.clampFocus();
    if (outcome === 'inserted') {
      this.markFresh(ticket.id);
      if (announce) this.announceNew(ticket);
    }
  }

  private markFresh(id: string): void {
    this.fresh.update((s) => new Set(s).add(id));
    clearTimeout(this.freshTimers.get(id));
    this.freshTimers.set(
      id,
      setTimeout(() => {
        this.freshTimers.delete(id);
        this.fresh.update((s) => {
          const next = new Set(s);
          next.delete(id);
          return next;
        });
      }, 4000),
    );
  }

  /** Polite, and at most one announcement every 3 s so a burst does not flood readers. */
  private announceNew(ticket: Ticket): void {
    const now = Date.now();
    if (now - this.lastAnnounce < 3000) return;
    this.lastAnnounce = now;
    void this.announcer.announce(`New ticket #${ticket.number}: ${ticket.subject}`, 'polite');
  }

  // ------------------------------------------------------------------ filters and views

  protected setFilter(filter: TicketFilter): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: filterToParams(filter),
      replaceUrl: filter.q !== this.filter().q,
    });
  }

  protected clearFilters(): void {
    this.setFilter(DEFAULT_FILTER);
  }

  private viewsKey(workspaceId: string): string {
    return `rs.inbox.views.${workspaceId}`;
  }

  private loadCustomViews(workspaceId: string): void {
    try {
      const raw = JSON.parse(this.store.get(this.viewsKey(workspaceId)) ?? '[]') as unknown;
      const list: unknown[] = Array.isArray(raw) ? raw : [];
      this.customViews.set(
        list
          .filter(
            (v): v is StoredView =>
              typeof v === 'object' &&
              v !== null &&
              typeof (v as StoredView).id === 'string' &&
              typeof (v as StoredView).name === 'string' &&
              typeof (v as StoredView).params === 'object',
          )
          .slice(0, 20),
      );
    } catch {
      this.customViews.set([]);
    }
  }

  protected saveView(name: string): void {
    const id = this.workspaceId();
    if (!id) return;
    const view: StoredView = {
      id: `v${Date.now().toString(36)}`,
      name,
      params: filterToParams(this.filter()),
    };
    const next = [...this.customViews(), view].slice(-20);
    this.customViews.set(next);
    this.store.set(this.viewsKey(id), JSON.stringify(next));
    this.toast.success(`View "${name}" saved`, { description: 'Saved in this browser.' });
  }

  protected deleteView(view: TicketView): void {
    const id = this.workspaceId();
    if (!id) return;
    const next = this.customViews().filter((v) => v.id !== view.id);
    this.customViews.set(next);
    this.store.set(this.viewsKey(id), JSON.stringify(next));
    this.toast.info(`View "${view.name}" deleted`);
  }

  protected setMode(mode: 'list' | 'board'): void {
    this.mode.set(mode);
    this.store.set(VIEW_MODE_KEY, mode);
  }

  // ------------------------------------------------------------------ selection and bulk

  protected toggle(id: string, checked?: boolean): void {
    this.selected.update((s) => {
      const next = new Set(s);
      if (checked ?? !next.has(id)) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  protected toggleAll(checked: boolean): void {
    this.selected.set(checked ? new Set(this.tickets().map((t) => t.id)) : new Set());
  }

  protected clearSelection(): void {
    this.selected.set(new Set());
    this.bulkTag.set(null);
  }

  protected onBulk(id: BulkId): void {
    if (id === 'tag:add' || id === 'tag:remove') {
      this.bulkTag.set(id === 'tag:add' ? 'add' : 'remove');
      this.bulkTagValue.set('');
      setTimeout(() =>
        this.host.nativeElement.querySelector<HTMLInputElement>('#bulk-tag')?.focus(),
      );
      return;
    }
    const [kind, value] = id.split(':') as [string, string];
    const me = this.meId();
    if (kind === 'status') {
      void this.runBulk(
        { type: 'status', status: value as TicketStatus },
        { status: value as TicketStatus },
      );
    } else if (kind === 'priority') {
      void this.runBulk(
        { type: 'priority', priority: value as TicketPriority },
        { priority: value as TicketPriority },
      );
    } else if (kind === 'assign') {
      const assigneeId = value === 'me' ? me : null;
      void this.runBulk({ type: 'assign', assigneeId }, { assigneeId });
    }
  }

  protected submitBulkTag(event: Event): void {
    event.preventDefault();
    const mode = this.bulkTag();
    const tag = this.bulkTagValue().trim().toLowerCase();
    if (!mode || !/^[\p{L}\p{N}][\p{L}\p{N} _:-]{0,39}$/u.test(tag)) return;
    this.bulkTag.set(null);
    void this.runBulk(
      mode === 'add' ? { type: 'addTags', tags: [tag] } : { type: 'removeTags', tags: [tag] },
      (t) => ({
        tags: mode === 'add' ? [...new Set([...t.tags, tag])] : t.tags.filter((x) => x !== tag),
      }),
    );
  }

  /** Applies a change to the given (default: selected) tickets optimistically, then saves it. */
  private async runBulk(
    action: BulkAction,
    changes: TicketChanges | ((t: Ticket) => TicketChanges),
    targets: readonly Ticket[] = this.selectedTickets(),
  ): Promise<void> {
    const id = this.workspaceId();
    if (!id || !targets.length || this.bulkBusy()) return;
    const base = new Map((this.page()?.tickets ?? []).map((t) => [t.id, t]));
    const patchIds: number[] = [];
    let set = this.patches();
    for (const t of targets) {
      const server = base.get(t.id) ?? t;
      const added = set.add(server, typeof changes === 'function' ? changes(server) : changes);
      set = added.set;
      patchIds.push(added.id);
    }
    this.patches.set(set);
    this.bulkBusy.set(true);
    const count = targets.length;
    try {
      const res = await firstValueFrom(
        this.api.bulk(
          id,
          targets.map((t) => t.id),
          action,
        ),
      );
      this.patches.update((s) => patchIds.reduce((acc, p) => acc.settle(p), s));
      const missing = res.results.filter((r) => r.outcome === 'not_found').length;
      this.toast.success(
        `${count - missing} ${count - missing === 1 ? 'ticket' : 'tickets'} updated`,
        missing ? { description: `${missing} no longer exist.` } : {},
      );
      this.clearSelection();
      setTimeout(() => {
        // The stream normally delivers the new versions; if not, fetch them.
        const stale = this.patches().patches.some((p) => patchIds.includes(p.id));
        if (!stale) return;
        this.patches.update((s) => patchIds.reduce((acc, p) => acc.drop(p), s));
        this.reload();
      }, SETTLE_FALLBACK_MS);
    } catch (err: unknown) {
      this.patches.update((s) => patchIds.reduce((acc, p) => acc.drop(p), s));
      this.toast.error('Nothing was changed', { description: toAppError(err).message });
    } finally {
      this.bulkBusy.set(false);
    }
  }

  // ------------------------------------------------------------------ keyboard

  private clampFocus(): void {
    const max = Math.max(0, this.tickets().length - 1);
    if (this.focusIndex() > max) this.focusIndex.set(max);
  }

  private focusRow(index: number): void {
    this.focusIndex.set(index);
    setTimeout(() => {
      this.host.nativeElement
        .querySelector<HTMLElement>(`[data-row-index="${index}"] .subject-link`)
        ?.focus();
    });
  }

  protected onRowFocus(index: number): void {
    this.focusIndex.set(index);
  }

  /** Single-key shortcuts; off with the shortcut toggle (WCAG 2.1.4) and while typing. */
  protected onKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (this.mode() !== 'list' || !this.singleKey() || isTypingTarget(event.target)) return;
    if (
      document.querySelector(
        '.cdk-overlay-container [role="dialog"], .cdk-overlay-container [role="menu"]',
      )
    )
      return;
    const list = this.tickets();
    if (!list.length) return;
    const index = Math.min(this.focusIndex(), list.length - 1);
    const current = list[index];
    switch (event.key) {
      case 'j':
        event.preventDefault();
        this.focusRow(Math.min(list.length - 1, index + 1));
        break;
      case 'k':
        event.preventDefault();
        this.focusRow(Math.max(0, index - 1));
        break;
      case 'x':
        if (!this.canUpdate() || !current) return;
        event.preventDefault();
        this.toggle(current.id);
        break;
      case 'e': {
        if (!this.canUpdate() || !current) return;
        event.preventDefault();
        const targets = this.selectedTickets().length ? this.selectedTickets() : [current];
        void this.runBulk({ type: 'status', status: 'resolved' }, { status: 'resolved' }, targets);
        break;
      }
      case 'a': {
        if (!this.canAssign() || !current) return;
        event.preventDefault();
        const me = this.meId();
        const targets = this.selectedTickets().length ? this.selectedTickets() : [current];
        void this.runBulk({ type: 'assign', assigneeId: me }, { assigneeId: me }, targets);
        break;
      }
      case 'Escape':
        if (this.selected().size) {
          event.preventDefault();
          this.clearSelection();
        }
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------ view helpers

  protected sla(ticket: Ticket) {
    return slaSummary(ticket, this.clock());
  }

  protected assigneeName(ticket: Ticket): string | null {
    if (ticket.assigneeId && ticket.assigneeId === this.meId()) return 'You';
    return this.directory.name(ticket.assigneeId);
  }

  protected customerName(ticket: Ticket): string {
    return ticket.customer.name ?? ticket.customer.email;
  }

  /** Opened by mail that failed sender checks (SPF/DKIM/DMARC). */
  protected unverified(ticket: Ticket): boolean {
    return ticket.unverifiedSender;
  }

  protected pending(ticket: Ticket): boolean {
    return this.patches().pendingFor(ticket.id);
  }
}
