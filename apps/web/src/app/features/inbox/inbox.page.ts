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
  type SavedView,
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
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import { type MenuItem, MenuComponent } from '../../ui/menu/menu.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { AiChatBadgeComponent } from '../tickets/ai-chat-badge.component';
import { AiHandoverNotifier } from '../tickets/data/ai-handover-notifier';
import { LiveIndicatorComponent } from '../tickets/live-indicator.component';
import {
  type LoadedPage,
  PatchSet,
  type TicketChanges,
  appendPage,
  mergeRefetch,
  removeTickets,
  upsertTicket,
} from '../tickets/data/live-list';
import { MembersDirectory } from '../tickets/data/members-directory';
import { senderLabel } from '../tickets/data/sender-risk';
import { SlaClock, slaSummary } from '../tickets/data/sla';
import { TicketApi } from '../tickets/data/ticket-api';
import { TicketCounts } from '../tickets/data/ticket-counts';
import { TicketTrashApi } from '../tickets/data/trash-api';
import {
  BUILT_IN_VIEWS,
  DEFAULT_FILTER,
  type TicketFilter,
  type TicketView,
  builtInViewCount,
  filterFromParams,
  filterFromQuery,
  filterToParams,
  filterToQuery,
  sameFilter,
} from '../tickets/data/ticket-filters';
import { type LiveEvent, WorkspaceEvents } from '../tickets/data/workspace-events';
import { CHANNEL_LABELS, InboxFiltersComponent } from './inbox-filters.component';
import { InboxReturnState } from './inbox-return';

const PAGE_SIZE = 25;
/** Bulk changes over this many tickets ask first (closing always asks). */
const BULK_CONFIRM_THRESHOLD = 10;
/** Undo stays possible for this long after a change. */
const UNDO_WINDOW_MS = 30_000;
/** New-ticket announcements are batched over this window (never dropped). */
const ANNOUNCE_BATCH_MS = 1500;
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

/** Views saved in this browser before they moved to the server (imported once, then removed). */
interface LegacyView {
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
    AiChatBadgeComponent,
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
  /** Owners and admins: delete, mark as spam, and the Deleted tickets view. */
  protected readonly canDelete = computed(() => {
    this.auth.role();
    return this.auth.can('tickets.delete');
  });
  private readonly trashApi = inject(TicketTrashApi);
  protected readonly deleting = signal(false);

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
  /** The row that holds keyboard focus; null until the person focuses one (review H2). */
  protected readonly focusedId = signal<string | null>(null);
  protected readonly fresh = signal<ReadonlySet<string>>(new Set());
  /** Bulk changes queued or in flight (they run one at a time, never dropped). */
  protected readonly bulkPending = signal(0);
  private bulkQueue: Promise<void> = Promise.resolve();
  protected readonly bulkTag = signal<'add' | 'remove' | null>(null);
  protected readonly bulkTagValue = signal('');
  protected readonly mode = signal<'list' | 'board'>(
    this.store.get(VIEW_MODE_KEY) === 'board' ? 'board' : 'list',
  );
  private readonly serverViews = signal<readonly SavedView[]>([]);
  private readonly ticketCounts = inject(TicketCounts);
  private readonly counts = this.ticketCounts.counts;
  /** Shared views are managed by admins (`workspace.update`), like the API. */
  protected readonly canShareViews = computed(() => {
    this.auth.role();
    return this.auth.can('workspace.update');
  });

  /** The one row link in the tab order: the focused row, else the first (roving tabindex). */
  protected readonly rovingId = computed(() => this.focusedId() ?? this.page()?.tickets[0]?.id);

  protected readonly tickets = computed(() => {
    const set = this.patches();
    return (this.page()?.tickets ?? []).map((t) => set.apply(t));
  });

  protected readonly views = computed<readonly TicketView[]>(() => {
    const counts = this.counts();
    const withCount = (view: TicketView, count: number | undefined): TicketView =>
      count === undefined ? view : { ...view, count };
    return [
      ...BUILT_IN_VIEWS.map((v) =>
        withCount(v, counts ? builtInViewCount(v.id, counts) : undefined),
      ),
      ...this.serverViews().map((v) =>
        withCount(
          {
            id: v.id,
            name: v.name,
            filter: filterFromQuery(v.filters),
            builtIn: false,
            shared: v.scope === 'shared',
            deletable: v.scope === 'shared' ? this.canShareViews() : v.ownerId === this.meId(),
          },
          counts?.views[v.id],
        ),
      ),
    ];
  });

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
  private readonly fallbackTimers = new Set<ReturnType<typeof setTimeout>>();
  private announceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAnnounce: Ticket[] = [];
  /** Last event seq applied per ticket: same-millisecond versions are ordered by seq. */
  private readonly lastSeq = new Map<string, number>();
  private readonly returnState = inject(InboxReturnState);
  private readonly handovers = inject(AiHandoverNotifier);
  private readonly confirm = inject(ConfirmService);

  constructor() {
    effect(() => {
      const id = this.workspaceId();
      untracked(() => {
        this.serverViews.set([]);
        if (id) void this.loadViews(id);
      });
    });

    // Load (and reload) for every filter or workspace change.
    effect(() => {
      const id = this.workspaceId();
      const filter = this.filter();
      untracked(() => {
        if (!id) return;
        this.selected.set(new Set());
        this.focusedId.set(null);
        void this.directory.load(id);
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
      for (const t of this.fallbackTimers) clearTimeout(t);
      if (this.announceTimer) clearTimeout(this.announceTimer);
    });
  }

  /**
   * First load, or a quiet refetch (reset, fallback). A refetch asks for as many rows as are
   * loaded, so "Load more" pages survive it, and keeps any row the screen has in a newer
   * version (review M2).
   */
  protected async load(workspaceId: string, filter: TicketFilter, quiet: boolean): Promise<void> {
    const seq = ++this.loadSeq;
    this.loadError.set(null);
    const want = quiet ? Math.max(PAGE_SIZE, this.page()?.tickets.length ?? 0) : PAGE_SIZE;
    if (quiet) this.refreshing.set(true);
    else this.page.set(null);
    try {
      let page: LoadedPage = { tickets: [], nextCursor: null };
      let cursor: string | undefined;
      do {
        const res = await firstValueFrom(
          this.api.list(workspaceId, {
            ...filterToQuery(filter),
            limit: String(Math.min(100, want - page.tickets.length)),
            ...(cursor ? { cursor } : {}),
          }),
        );
        if (seq !== this.loadSeq) return;
        page = appendPage(page, res);
        cursor = res.nextCursor ?? undefined;
      } while (cursor && page.tickets.length < want);
      this.page.set(quiet ? mergeRefetch(this.page(), page) : page);
      if (!quiet) this.restoreReturnPoint();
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
    // Badge counts piggyback on this page's stream (they never open one of their own).
    if (event.kind === 'reset' || event.type.startsWith('ticket.')) this.ticketCounts.schedule();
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
          event.seq,
        );
        break;
      case 'ticket.merged':
        this.page.update((p) => (p ? removeTickets(p, event.data.sourceIds) : p));
        break;
      case 'ticket.deleted':
        this.dropTickets([event.data.ticketId]);
        break;
      case 'ticket.restored':
        this.applyServer(event.data.ticket, false, event.seq);
        break;
      case 'member.updated':
        this.directory.rename(event.data.userId, event.data.displayName);
        break;
      case 'ai.chat.handover':
        // The ticket itself arrives as ticket.updated; this is the "needs a person" nudge.
        this.handovers.notify(event.data);
        this.ticketCounts.schedule();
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

  private applyServer(ticket: Ticket, announce = false, seq: number | null = null): void {
    const current = this.page();
    if (!current) return;
    const tieWins = seq !== null && seq > (this.lastSeq.get(ticket.id) ?? 0);
    if (seq !== null) this.lastSeq.set(ticket.id, Math.max(seq, this.lastSeq.get(ticket.id) ?? 0));
    const { page, outcome } = upsertTicket(current, ticket, this.filter(), this.meId(), tieWins);
    this.patches.update((set) => set.observe(ticket));
    if (outcome === 'ignored') return;
    this.page.set(page);
    if (outcome === 'removed') {
      this.selected.update((s) => {
        if (!s.has(ticket.id)) return s;
        const next = new Set(s);
        next.delete(ticket.id);
        return next;
      });
    }
    if (outcome === 'removed' && this.focusedId() === ticket.id) this.focusedId.set(null);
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

  /** Polite and batched: a burst becomes one "3 new tickets, latest #42: ..." (none dropped). */
  private announceNew(ticket: Ticket): void {
    this.pendingAnnounce.push(ticket);
    if (this.announceTimer) return;
    this.announceTimer = setTimeout(() => {
      this.announceTimer = null;
      const batch = this.pendingAnnounce;
      this.pendingAnnounce = [];
      const latest = batch.at(-1);
      if (!latest) return;
      const text =
        batch.length === 1
          ? `New ticket #${latest.number}: ${latest.subject}`
          : `${batch.length} new tickets, latest #${latest.number}: ${latest.subject}`;
      void this.announcer.announce(text, 'polite');
    }, ANNOUNCE_BATCH_MS);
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

  private legacyViewsKey(workspaceId: string): string {
    return `rs.inbox.views.${workspaceId}`;
  }

  /** Personal and shared views from the server (ordered by position). */
  private async loadViews(workspaceId: string): Promise<void> {
    try {
      await this.importLegacyViews(workspaceId);
      const res = await firstValueFrom(this.api.views(workspaceId));
      if (workspaceId !== this.workspaceId()) return;
      this.serverViews.set(res.views);
      // Counts fetched before a view existed (or still cached) lack it: refetch once.
      const counted = this.counts()?.views ?? {};
      if (res.views.some((v) => !(v.id in counted))) this.ticketCounts.schedule();
    } catch {
      // Built-in views still work; saved ones come back on the next visit.
    }
  }

  /** Views saved in this browser by the earlier inbox become personal server views, once. */
  private async importLegacyViews(workspaceId: string): Promise<void> {
    const key = this.legacyViewsKey(workspaceId);
    const raw = this.store.get(key);
    if (raw === null) return;
    let list: LegacyView[] = [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      list = (Array.isArray(parsed) ? (parsed as unknown[]) : []).filter((v): v is LegacyView => {
        if (typeof v !== 'object' || v === null) return false;
        const { name, params } = v as Record<string, unknown>;
        return typeof name === 'string' && typeof params === 'object' && params !== null;
      });
    } catch {
      // Unreadable: nothing to import.
    }
    for (const v of list.slice(0, 20)) {
      await firstValueFrom(
        this.api.createView(workspaceId, {
          name: v.name.slice(0, 80) || 'Saved view',
          scope: 'personal',
          filters: filterToQuery(filterFromParams(v.params)),
        }),
      );
    }
    this.store.remove(key);
  }

  protected async saveView(request: { name: string; shared: boolean }): Promise<void> {
    const id = this.workspaceId();
    if (!id) return;
    try {
      const res = await firstValueFrom(
        this.api.createView(id, {
          name: request.name,
          scope: request.shared && this.canShareViews() ? 'shared' : 'personal',
          filters: filterToQuery(this.filter()),
        }),
      );
      this.serverViews.update((list) => [...list, res.view]);
      this.ticketCounts.schedule();
      this.toast.success(`View "${request.name}" saved`, {
        description: res.view.scope === 'shared' ? 'Every member can use it.' : 'Only you see it.',
      });
    } catch (err: unknown) {
      this.toast.error('Could not save the view', { description: toAppError(err).message });
    }
  }

  protected async deleteView(view: TicketView): Promise<void> {
    const id = this.workspaceId();
    if (!id || !view.deletable) return;
    if (view.shared) {
      const ok = await this.confirm.ask({
        title: `Delete the shared view "${view.name}"?`,
        message: 'It disappears for every member of this workspace.',
        confirmLabel: 'Delete view',
        tone: 'danger',
      });
      if (!ok) return;
    }
    try {
      await firstValueFrom(this.api.deleteView(id, view.id));
      this.serverViews.update((list) => list.filter((v) => v.id !== view.id));
      this.toast.info(`View "${view.name}" deleted`);
    } catch (err: unknown) {
      this.toast.error('Could not delete the view', { description: toAppError(err).message });
    }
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
    if (kind === 'status') void this.setStatus(value as TicketStatus, this.selectedTickets());
    else if (kind === 'priority') {
      void this.runBulk(
        { type: 'priority', priority: value as TicketPriority },
        { priority: value as TicketPriority },
        this.selectedTickets(),
        `Priority set to ${PRIORITY_STYLES[value as TicketPriority].label}`,
      );
    } else if (kind === 'assign') {
      void this.assign(value === 'me' ? this.meId() : null, this.selectedTickets());
    }
  }

  private dropTickets(ids: readonly string[]): void {
    this.page.update((p) => (p ? removeTickets(p, ids) : p));
    this.selected.update((s) => {
      if (!ids.some((id) => s.has(id))) return s;
      const next = new Set(s);
      for (const id of ids) next.delete(id);
      return next;
    });
    if (ids.includes(this.focusedId() ?? '')) this.focusedId.set(null);
  }

  /**
   * Deletes the selected tickets (or marks them as spam): they move to Deleted tickets, where
   * they can be restored for 30 days. Undo in the toast restores them at once.
   */
  protected async deleteSelected(reason: 'deleted' | 'spam'): Promise<void> {
    const ws = this.workspaceId();
    const targets = this.selectedTickets();
    if (!ws || targets.length === 0 || this.deleting()) return;
    const n = targets.length;
    const what = n === 1 ? `ticket #${String(targets[0]?.number)}` : `${String(n)} tickets`;
    const ok = await this.confirm.ask({
      title: reason === 'spam' ? `Mark ${what} as spam?` : `Delete ${what}?`,
      message:
        (reason === 'spam'
          ? 'They are deleted and labelled spam. New mail from the same sender still opens a new ticket. '
          : '') +
        'Deleted tickets can be restored from Deleted tickets for 30 days, then they are erased with their messages and AI records.',
      confirmLabel: reason === 'spam' ? 'Mark as spam' : 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    this.deleting.set(true);
    try {
      const res = await firstValueFrom(
        this.trashApi.bulkDelete(
          ws,
          targets.map((t) => t.id),
          reason,
        ),
      );
      const done = res.results.filter((r) => r.outcome === 'deleted').map((r) => r.id);
      this.dropTickets(res.results.map((r) => r.id));
      this.ticketCounts.schedule();
      const label = done.length === 1 ? '1 ticket' : `${String(done.length)} tickets`;
      this.toast.success(reason === 'spam' ? `${label} marked as spam` : `${label} deleted`, {
        description:
          done.length < n
            ? `${String(n - done.length)} had already been deleted.`
            : 'Find them under Deleted tickets for 30 days.',
        ...(done.length
          ? { action: { label: 'Undo', run: () => void this.undoDelete(ws, done) } }
          : {}),
      });
    } catch (err: unknown) {
      this.toast.error('Could not delete the tickets', { description: toAppError(err).message });
    } finally {
      this.deleting.set(false);
    }
  }

  private async undoDelete(ws: string, ids: readonly string[]): Promise<void> {
    const results = await Promise.allSettled(
      ids.map((id) => firstValueFrom(this.trashApi.restore(ws, id))),
    );
    for (const r of results) if (r.status === 'fulfilled') this.applyServer(r.value);
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) this.toast.error(`${String(failed)} could not be restored`);
    else this.toast.success(ids.length === 1 ? 'Ticket restored' : 'Tickets restored');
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
      this.selectedTickets(),
      mode === 'add' ? `Tag "${tag}" added` : `Tag "${tag}" removed`,
    );
  }

  private async setStatus(status: TicketStatus, targets: readonly Ticket[]): Promise<void> {
    await this.runBulk(
      { type: 'status', status },
      { status },
      targets,
      status === 'resolved' ? 'Resolved' : `Marked ${STATUS_STYLES[status].label.toLowerCase()}`,
    );
  }

  private async assign(assigneeId: string | null, targets: readonly Ticket[]): Promise<void> {
    await this.runBulk(
      { type: 'assign', assigneeId },
      { assigneeId },
      targets,
      assigneeId === null ? 'Unassigned' : 'Assigned to you',
    );
  }

  /**
   * Applies one change to explicit targets: optimistic at once, saved through the bulk API,
   * then an Undo toast. Changes are queued and sent one at a time, never dropped: a second
   * shortcut or an Undo clicked while a change is in flight runs right after it (final check
   * N1). Closing, or touching more than BULK_CONFIRM_THRESHOLD tickets, asks first (H2).
   */
  private async runBulk(
    action: BulkAction,
    changes: TicketChanges | ((t: Ticket) => TicketChanges),
    targets: readonly Ticket[],
    verb: string,
    undoable = true,
  ): Promise<void> {
    const id = this.workspaceId();
    if (!id || !targets.length) return;
    const count = targets.length;
    const noun = `${count} ${count === 1 ? 'ticket' : 'tickets'}`;
    const closing = action.type === 'status' && action.status === 'closed';
    if (undoable && (closing || count > BULK_CONFIRM_THRESHOLD)) {
      const ok = await this.confirm.ask({
        title: closing ? `Close ${noun}?` : `Change ${noun}?`,
        message: closing
          ? 'Closed tickets are read-only; a new customer message opens a new ticket.'
          : `${verb} on ${noun}, including rows that are not on screen.`,
        confirmLabel: closing ? 'Close tickets' : 'Apply',
        ...(closing ? { tone: 'danger' as const } : {}),
      });
      if (!ok) return;
    }
    // Shown at once; sent when its turn in the queue comes.
    const base = new Map((this.page()?.tickets ?? []).map((t) => [t.id, t]));
    const before = targets.map((t) => base.get(t.id) ?? t);
    const patchIds: number[] = [];
    let set = this.patches();
    for (const server of before) {
      const added = set.add(server, typeof changes === 'function' ? changes(server) : changes);
      set = added.set;
      patchIds.push(added.id);
    }
    this.patches.set(set);
    if (undoable) this.clearSelection();
    await this.enqueue(() => this.sendBulk(id, action, before, patchIds, noun, verb, undoable));
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.bulkPending.update((n) => n + 1);
    const run = this.bulkQueue.then(task).finally(() => {
      this.bulkPending.update((n) => n - 1);
    });
    this.bulkQueue = run.catch(() => undefined);
    return run;
  }

  private async sendBulk(
    workspaceId: string,
    action: BulkAction,
    before: readonly Ticket[],
    patchIds: readonly number[],
    noun: string,
    verb: string,
    undoable: boolean,
  ): Promise<void> {
    try {
      const res = await firstValueFrom(
        this.api.bulk(
          workspaceId,
          before.map((t) => t.id),
          action,
        ),
      );
      // The response carries each ticket after the change: apply it (newer wins), then settle.
      const after = new Map<string, string>();
      for (const r of res.results) {
        if (r.ticket) {
          after.set(r.id, r.ticket.updatedAt);
          this.applyServer(r.ticket);
        }
      }
      const now = new Map((this.page()?.tickets ?? []).map((t) => [t.id, t]));
      this.patches.update((s) =>
        patchIds.reduce((acc, p, i) => acc.settle(p, now.get(before[i]?.id ?? '')), s),
      );
      const changed = res.results.filter((r) => r.outcome === 'updated').map((r) => r.id);
      const missing = res.results.filter((r) => r.outcome === 'not_found').length;
      const doneAt = Date.now();
      this.toast.success(`${verb}: ${noun}`, {
        ...(missing ? { description: `${missing} no longer exist.` } : {}),
        ...(undoable && changed.length
          ? {
              action: {
                label: 'Undo',
                run: () => {
                  void this.undo(
                    before.filter((t) => changed.includes(t.id)),
                    after,
                    action,
                    doneAt,
                  );
                },
              },
            }
          : {}),
      });
      this.scheduleFallback(patchIds);
    } catch (err: unknown) {
      this.patches.update((s) => patchIds.reduce((acc, p) => acc.drop(p), s));
      this.toast.error('Nothing was changed', { description: toAppError(err).message });
    }
  }

  /** Normally the response or the stream delivers the new versions; if not within 8 s, refetch. */
  private scheduleFallback(patchIds: readonly number[]): void {
    if (!this.patches().has(patchIds)) return;
    const timer = setTimeout(() => {
      this.fallbackTimers.delete(timer);
      if (!this.patches().has(patchIds)) return;
      this.patches.update((s) => patchIds.reduce((acc, p) => acc.drop(p), s));
      this.reload();
    }, SETTLE_FALLBACK_MS);
    this.fallbackTimers.add(timer);
  }

  /**
   * Puts each ticket back to its value before the change, unless someone changed it since
   * (its version is no longer the one our change produced): those are left alone and named.
   * Runs through the queue, so it is never lost behind a change in flight.
   */
  private async undo(
    previous: readonly Ticket[],
    after: ReadonlyMap<string, string>,
    action: BulkAction,
    doneAt: number,
  ): Promise<void> {
    if (Date.now() - doneAt > UNDO_WINDOW_MS) {
      this.toast.info('Too late to undo', { description: 'Change the tickets directly instead.' });
      return;
    }
    await this.enqueue(async () => {
      const ws = this.workspaceId();
      if (!ws) return;
      const onScreen = new Map((this.page()?.tickets ?? []).map((t) => [t.id, t]));
      const untouched: Ticket[] = [];
      let conflicts = 0;
      for (const t of previous) {
        let current = onScreen.get(t.id);
        if (!current) {
          try {
            current = (await firstValueFrom(this.api.get(ws, t.id))).ticket;
          } catch {
            current = undefined;
          }
        }
        const expected = after.get(t.id);
        if (current && expected && current.updatedAt === expected) untouched.push(t);
        else conflicts++;
      }
      if (conflicts) {
        this.toast.info(
          `${conflicts} ${conflicts === 1 ? 'ticket was' : 'tickets were'} changed by someone else`,
          { description: 'Left as they are; Undo only reverts tickets nobody touched since.' },
        );
      }
      // Queued: the reverting calls below run after this task (no deadlock in the queue).
      void this.revert(untouched, action);
    });
  }

  private async revert(previous: readonly Ticket[], action: BulkAction): Promise<void> {
    const groups = new Map<string, Ticket[]>();
    const keyOf = (t: Ticket): string => {
      switch (action.type) {
        case 'status':
          return t.status;
        case 'priority':
          return t.priority;
        case 'assign':
          return t.assigneeId ?? '';
        case 'addTags':
          return action.tags.every((tag) => t.tags.includes(tag)) ? 'skip' : 'remove';
        case 'removeTags':
          return action.tags.some((tag) => t.tags.includes(tag)) ? 'add' : 'skip';
      }
    };
    for (const t of previous) {
      const key = keyOf(t);
      if (key !== 'skip') groups.set(key, [...(groups.get(key) ?? []), t]);
    }
    for (const [key, tickets] of groups) {
      const revert: BulkAction =
        action.type === 'status'
          ? { type: 'status', status: key as TicketStatus }
          : action.type === 'priority'
            ? { type: 'priority', priority: key as TicketPriority }
            : action.type === 'assign'
              ? { type: 'assign', assigneeId: key || null }
              : key === 'remove'
                ? { type: 'removeTags', tags: action.tags }
                : { type: 'addTags', tags: action.type === 'removeTags' ? action.tags : [] };
      const restore = (t: Ticket): TicketChanges =>
        revert.type === 'status'
          ? { status: t.status }
          : revert.type === 'priority'
            ? { priority: t.priority }
            : revert.type === 'assign'
              ? { assigneeId: t.assigneeId }
              : { tags: t.tags };
      await this.runBulk(revert, restore, tickets, 'Undone', false);
    }
  }

  // ------------------------------------------------------------------ keyboard

  /**
   * Moves real focus now, not on a timer: the next key (a fast typist, or x right after k)
   * must act on the row the person just moved to.
   */
  private focusRow(id: string): void {
    this.focusedId.set(id);
    this.host.nativeElement
      .querySelector<HTMLElement>(`[data-ticket-id="${id}"] .subject-link`)
      ?.focus();
  }

  protected onRowFocus(id: string): void {
    this.focusedId.set(id);
  }

  /** The ticket whose row contains the event target (real focus), if any. */
  private rowTicket(target: EventTarget | null): Ticket | null {
    const row = target instanceof Element ? target.closest<HTMLElement>('[data-ticket-id]') : null;
    const id = row?.dataset['ticketId'];
    return id ? (this.tickets().find((t) => t.id === id) ?? null) : null;
  }

  /** Explicit targets only: the selection, else the focused row; nothing otherwise. */
  private shortcutTargets(target: EventTarget | null): readonly Ticket[] {
    const selected = this.selectedTickets();
    if (selected.length) return selected;
    const row = this.rowTicket(target);
    return row ? [row] : [];
  }

  /** Remembers the row and scroll position so Back returns here (review M5). */
  protected rememberReturn(ticketId: string): void {
    this.returnState.remember(this.router.url, ticketId, window.scrollY);
  }

  private restoreReturnPoint(): void {
    const point = this.returnState.take(this.router.url);
    if (!point) return;
    // After the shell has focused the page heading (it runs after the first render).
    setTimeout(() => {
      window.scrollTo({ top: point.scrollY });
      const link = this.host.nativeElement.querySelector<HTMLElement>(
        `[data-ticket-id="${point.ticketId}"] .subject-link`,
      );
      if (link) {
        this.focusedId.set(point.ticketId);
        link.focus({ preventScroll: true });
      }
    }, 50);
  }

  /**
   * Single-key shortcuts; off with the shortcut toggle (WCAG 2.1.4) and while typing.
   * j/k move real focus between rows; x, e and a act only on an explicit target (the
   * selection, or the row that has focus) and do nothing otherwise (review H2).
   */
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
    const row = this.rowTicket(event.target);
    const index = row ? list.findIndex((t) => t.id === row.id) : -1;
    switch (event.key) {
      case 'j': {
        event.preventDefault();
        const next = list[index < 0 ? 0 : Math.min(list.length - 1, index + 1)];
        if (next) this.focusRow(next.id);
        break;
      }
      case 'k': {
        event.preventDefault();
        const prev = list[index < 0 ? 0 : Math.max(0, index - 1)];
        if (prev) this.focusRow(prev.id);
        break;
      }
      case 'x':
        if (!this.canUpdate() || !row) return;
        event.preventDefault();
        this.toggle(row.id);
        break;
      case 'e': {
        const targets = this.shortcutTargets(event.target);
        if (!this.canUpdate() || !targets.length) return;
        event.preventDefault();
        void this.setStatus('resolved', targets);
        break;
      }
      case 'a': {
        const targets = this.shortcutTargets(event.target);
        if (!this.canAssign() || !targets.length) return;
        event.preventDefault();
        void this.assign(this.meId(), targets);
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

  /** Display names are chosen by the sender: the address is always shown too (review M3). */
  protected customerName(ticket: Ticket): string {
    return senderLabel(ticket.customer.name, ticket.customer.email);
  }

  /** Opened by mail that failed sender checks (SPF/DKIM/DMARC). */
  protected unverified(ticket: Ticket): boolean {
    return ticket.unverifiedSender;
  }

  protected pending(ticket: Ticket): boolean {
    return this.patches().pendingFor(ticket.id);
  }
}
