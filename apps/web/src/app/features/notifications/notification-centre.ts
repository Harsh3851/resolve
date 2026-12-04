import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import {
  type Notification,
  type NotificationReadEvent,
  notificationDetail,
  notificationTitle,
} from '@resolve/shared';
import { type Subscription, filter, firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { type LiveEvent, WorkspaceEvents } from '../../core/realtime/workspace-events';
import { PreferenceStore } from '../../core/storage/preference-store';
import { ToastService } from '../../ui/toast/toast.service';
import { DesktopNotifications } from './desktop-notifications';
import { NotificationPreferences, notificationPrefKey } from './notification-preferences';
import { NotificationSound } from './notification-sound';
import { NotificationsApi } from './notifications-api';

/** Arrivals within this window share one toast ("3 new tickets"). */
export const ANNOUNCE_BURST_MS = 1_200;
/** A background tab waits this much longer, so a visible tab announces first. */
export const HIDDEN_CLAIM_DELAY_MS = 2_000;
/** Fallback polling while the event stream is down (visible / background tab). */
export const POLL_VISIBLE_MS = 30_000;
export const POLL_HIDDEN_MS = 120_000;
/** Slow reconcile while the stream is live (missed read receipts, trimmed items). */
export const RECONCILE_MS = 300_000;
export const PAGE_SIZE = 20;
const TOAST_MS = 12_000;
/** Ids remembered to drop replays and duplicates (the cap per member is 200). */
const KNOWN_LIMIT = 600;

const TICKET_URL = /^\/tickets\/([0-9a-f]{24})(?:[/?#]|$)/;
const TITLE_PREFIX = /^\(\d+\+?\) /;

/** The "announced up to" mark of a member in a workspace, shared by the browser's tabs. */
export const announcedKey = (userId: string, workspaceId: string): string =>
  `rs.notifications.${userId}.${workspaceId}.announced`;

/** Badge text: the count, capped at 99+. */
export function badgeLabel(n: number): string {
  return n > 99 ? '99+' : String(n);
}

export type FeedStatus = 'idle' | 'loading' | 'ready' | 'error';

const time = (n: Pick<Notification, 'createdAt'>): number => Date.parse(n.createdAt);

/** Newest first; ObjectIds break ties within a millisecond. */
const newestFirst = (a: Notification, b: Notification): number =>
  time(b) - time(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Toast and desktop text for one or several new items. */
export function announcement(items: readonly Notification[]): {
  title: string;
  description: string;
} {
  const [first] = items;
  if (!first) return { title: '', description: '' };
  if (items.length === 1)
    return { title: notificationTitle(first), description: notificationDetail(first) };
  const count = String(items.length);
  const allTickets = items.every((n) => n.type === 'ticket_created');
  return {
    title: allTickets ? `${count} new tickets` : `${count} new notifications`,
    description: `${notificationTitle(first)} and ${String(items.length - 1)} more`,
  };
}

/**
 * The member's notification centre for the active workspace (ADR-0024): the bell's feed, the
 * unread badge, toasts, the Inbox pulse, the title prefix, and the optional chime and desktop
 * alert.
 *
 * Live first: new items and read receipts come on the tab's shared event stream (the hub),
 * delivered to their recipient only. Polling is the fallback while the stream is down and a
 * slow reconcile while it is up. The first load primes a baseline and raises the browser-wide
 * "announced up to" mark, so a reload, a second tab or a replay never announces an old item;
 * a new item is announced by the first tab that moves the mark past it (visible tabs first).
 */
@Injectable({ providedIn: 'root' })
export class NotificationCentre {
  private readonly hub = inject(WorkspaceEvents);
  private readonly api = inject(NotificationsApi);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly doc = inject(DOCUMENT);
  private readonly store = inject(PreferenceStore);
  private readonly preferences = inject(NotificationPreferences);
  private readonly sound = inject(NotificationSound);
  private readonly desktop = inject(DesktopNotifications);

  private readonly _items = signal<readonly Notification[]>([]);
  private readonly _unread = signal(0);
  private readonly _status = signal<FeedStatus>('idle');
  private readonly _nextBefore = signal<string | null>(null);
  private readonly _loadingMore = signal(false);
  private readonly _arrival = signal(0);
  private readonly _panelRequests = signal(0);
  private readonly _hidden = signal(false);
  private readonly _workspaceId = signal<string | null>(null);
  private readonly _viewingTicket = signal<string | null>(null);

  readonly items = this._items.asReadonly();
  readonly unread = this._unread.asReadonly();
  readonly status = this._status.asReadonly();
  readonly loadingMore = this._loadingMore.asReadonly();
  readonly hasMore = computed(() => this._nextBefore() !== null);
  /** Bumps on every real arrival (never on load, replay or reload): the Inbox pulse. */
  readonly arrival = this._arrival.asReadonly();
  /** Bumps when a burst toast's "Open" asks for the bell's list. */
  readonly panelRequests = this._panelRequests.asReadonly();
  readonly active = computed(() => this._workspaceId() !== null);

  private userId: string | null = null;
  /** Drops responses of a previous workspace or session. */
  private generation = 0;
  private primed = false;
  /** Live arrivals that came before the first load answered. */
  private early: Notification[] = [];
  private readonly known = new Set<string>();
  /** Fallback for the shared mark when storage is blocked. */
  private memoryMark = 0;
  private pending: Notification[] = [];
  private burstTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFetchAt = 0;
  private sub: Subscription | null = null;
  private titleObserver: MutationObserver | null = null;

  constructor() {
    const win = this.doc.defaultView;
    const onVisibility = (): void => {
      const hidden = this.doc.visibilityState === 'hidden';
      this._hidden.set(hidden);
      if (!hidden) this.onVisible();
    };
    const onStorage = (e: StorageEvent): void => {
      const userId = this.userId;
      if (!userId || !e.key) return;
      if (
        e.key === notificationPrefKey(userId, 'sound') ||
        e.key === notificationPrefKey(userId, 'desktop')
      ) {
        this.preferences.refresh();
      }
    };
    this._hidden.set(this.doc.visibilityState === 'hidden');
    this.doc.addEventListener('visibilitychange', onVisibility);
    win?.addEventListener('storage', onStorage);

    const nav = this.router.events
      .pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd))
      .subscribe(() => {
        this.syncViewing();
      });

    // "(3) Inbox · Resolve" while the tab is in the background and something is unread.
    effect(() => {
      this._hidden();
      this._unread();
      this._workspaceId();
      untracked(() => {
        this.applyTitle();
      });
    });

    inject(DestroyRef).onDestroy(() => {
      this.stop();
      nav.unsubscribe();
      this.doc.removeEventListener('visibilitychange', onVisibility);
      win?.removeEventListener('storage', onStorage);
    });
  }

  /** Follows the active workspace of the signed-in member; null stops everything. */
  start(workspaceId: string | null, userId: string | null): void {
    if (workspaceId === this._workspaceId() && userId === this.userId) return;
    this.stop();
    if (!workspaceId || !userId) return;
    this.userId = userId;
    this._workspaceId.set(workspaceId);
    this._status.set('loading');
    this.memoryMark = 0;
    this.sub = this.hub.events(workspaceId).subscribe((event) => {
      this.onEvent(event);
    });
    this.observeTitle();
    this.syncViewing();
    void this.refresh();
  }

  stop(): void {
    this.generation++;
    this.sub?.unsubscribe();
    this.sub = null;
    if (this.burstTimer) clearTimeout(this.burstTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.burstTimer = null;
    this.pollTimer = null;
    this.titleObserver?.disconnect();
    this.titleObserver = null;
    this.pending = [];
    this.early = [];
    this.known.clear();
    this.primed = false;
    this.userId = null;
    this._workspaceId.set(null);
    this._items.set([]);
    this._unread.set(0);
    this._status.set('idle');
    this._nextBefore.set(null);
    this._loadingMore.set(false);
    this.applyTitle();
  }

  /** Retries the first load after an error. */
  retry(): void {
    this._status.set('loading');
    void this.refresh();
  }

  async loadMore(): Promise<void> {
    const ws = this._workspaceId();
    const before = this._nextBefore();
    if (!ws || !before || this._loadingMore()) return;
    const gen = this.generation;
    this._loadingMore.set(true);
    try {
      const page = await firstValueFrom(this.api.list(ws, { before, limit: PAGE_SIZE }));
      if (gen !== this.generation) return;
      const older = page.notifications.filter((n) => !this.known.has(n.id));
      for (const n of older) this.remember(n.id);
      this._items.update((items) => [...items, ...older].sort(newestFirst));
      this._nextBefore.set(page.nextBefore);
      this._unread.set(page.unreadCount);
    } catch (err: unknown) {
      if (gen === this.generation) {
        this.toast.error('Could not load older notifications', {
          description: toAppError(err).message,
        });
      }
    } finally {
      if (gen === this.generation) this._loadingMore.set(false);
    }
  }

  /** Marks one item read and opens its ticket. */
  open(n: Notification): void {
    void this.markRead(n);
    void this.router.navigate(['/tickets', n.ticketId]);
  }

  async markRead(n: Notification): Promise<void> {
    const ws = this._workspaceId();
    if (!ws || n.readAt !== null) return;
    const gen = this.generation;
    const before = this.snapshot();
    this.setRead((i) => i.id === n.id);
    try {
      const res = await firstValueFrom(this.api.markRead(ws, n.id));
      if (gen === this.generation) this._unread.set(res.unreadCount);
    } catch {
      // Not found (expired or trimmed) or offline: the next reconcile settles it.
      if (gen === this.generation) this.restore(before);
    }
  }

  async markAllRead(): Promise<void> {
    const ws = this._workspaceId();
    if (!ws || this._unread() === 0) return;
    const gen = this.generation;
    const before = this.snapshot();
    this.setRead(() => true);
    this._unread.set(0);
    try {
      const res = await firstValueFrom(this.api.markAllRead(ws));
      if (gen === this.generation) this._unread.set(res.unreadCount);
    } catch (err: unknown) {
      if (gen !== this.generation) return;
      this.restore(before);
      this.toast.error('Could not mark notifications as read', {
        description: toAppError(err).message,
      });
    }
  }

  /** The member opened a ticket: its notifications are read (older ones beyond the list too). */
  async markTicketRead(ticketId: string): Promise<void> {
    const ws = this._workspaceId();
    if (!ws || this._unread() === 0) return;
    const gen = this.generation;
    this.setRead((i) => i.ticketId === ticketId);
    try {
      const res = await firstValueFrom(this.api.markTicketRead(ws, ticketId));
      if (gen === this.generation) this._unread.set(res.unreadCount);
    } catch {
      // Optional: the items stay unread on the server and the next reconcile shows that.
      if (gen === this.generation) this.schedulePoll(0);
    }
  }

  /** Asks the bell to open its list (a burst toast's "Open"). */
  requestPanel(): void {
    this._panelRequests.update((n) => n + 1);
  }

  // --- live events -----------------------------------------------------------------------

  private onEvent(event: LiveEvent): void {
    if (event.kind === 'reset') {
      // History is gone (or the stream restarted): reconcile with the feed.
      this.schedulePoll(0);
      return;
    }
    if (event.type === 'notification.created') {
      this.receive(event.data.notification, true);
    } else if (event.type === 'notification.read') {
      this.applyReceipt(event.data);
    }
  }

  private receive(n: Notification, live: boolean): void {
    if (!this.primed) {
      this.early.push(n);
      return;
    }
    if (this.known.has(n.id)) return;
    this.remember(n.id);
    this._items.update((items) => [n, ...items].sort(newestFirst));
    if (live && n.readAt === null) this._unread.update((u) => u + 1);
    if (n.readAt !== null) return;
    if (this.viewing(n.ticketId)) {
      // On screen already: read at once, nothing to announce.
      this.raiseMark(time(n));
      void this.markTicketRead(n.ticketId);
      return;
    }
    this._arrival.update((a) => a + 1);
    this.pending.push(n);
    if (!this.burstTimer) {
      const delay = ANNOUNCE_BURST_MS + (this._hidden() ? HIDDEN_CLAIM_DELAY_MS : 0);
      this.burstTimer = setTimeout(() => {
        this.burstTimer = null;
        this.flush();
      }, delay);
    }
  }

  private applyReceipt(r: NotificationReadEvent): void {
    if (r.scope === 'one') this.setRead((i) => i.id === r.id);
    else if (r.scope === 'ticket') this.setRead((i) => i.ticketId === r.ticketId);
    else this.setRead(() => true);
    this._unread.set(r.unreadCount);
  }

  /** Announces what no other tab has: check-and-set on the shared mark. */
  private flush(): void {
    const batch = this.pending;
    this.pending = [];
    const mark = this.readMark();
    const readIds = new Set(
      this._items()
        .filter((i) => i.readAt !== null)
        .map((i) => i.id),
    );
    const fresh = batch.filter(
      (n) => time(n) > mark && !readIds.has(n.id) && !this.viewing(n.ticketId),
    );
    this.raiseMark(Math.max(mark, ...batch.map(time)));
    if (fresh.length === 0) return;
    fresh.sort(newestFirst);
    this.announce(fresh);
  }

  private announce(items: readonly Notification[]): void {
    const { title, description } = announcement(items);
    const [first] = items;
    if (!first) return;
    const single = items.length === 1 || items.every((n) => n.ticketId === first.ticketId);
    const openIt = (): void => {
      if (single) this.open(first);
      else this.requestPanel();
    };
    this.toast.show(title, {
      tone: 'info',
      description,
      duration: TOAST_MS,
      action: { label: 'Open', run: openIt },
    });
    const prefs = this.preferences.prefs();
    if (prefs.sound) this.sound.play();
    if (prefs.desktop && this._hidden()) {
      this.desktop.show({
        title,
        body: description,
        tag: single
          ? `rs-notification-${first.id}`
          : `rs-notifications-${this._workspaceId() ?? ''}`,
        onClick: openIt,
      });
    }
  }

  // --- feed loading ----------------------------------------------------------------------

  /** First load (primes the baseline) or a reconcile with the newest page. */
  private async refresh(): Promise<void> {
    const ws = this._workspaceId();
    if (!ws) return;
    const gen = this.generation;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    try {
      const page = await firstValueFrom(this.api.list(ws, { limit: PAGE_SIZE }));
      if (gen !== this.generation) return;
      this.lastFetchAt = Date.now();
      if (!this.primed) this.prime(page.notifications, page.nextBefore);
      else this.reconcile(page.notifications);
      this._unread.set(page.unreadCount);
      this._status.set('ready');
    } catch {
      if (gen !== this.generation) return;
      // Before the first answer the bell shows the error; later, the last known list stays.
      if (!this.primed) this._status.set('error');
    } finally {
      if (gen === this.generation) this.schedulePoll();
    }
  }

  private prime(items: readonly Notification[], nextBefore: string | null): void {
    for (const n of items) this.remember(n.id);
    this._items.set([...items].sort(newestFirst));
    this._nextBefore.set(nextBefore);
    // Everything that exists now is the baseline: a reload never announces it.
    this.raiseMark(Math.max(0, ...items.map(time)));
    this.primed = true;
    const early = this.early;
    this.early = [];
    for (const n of early) this.receive(n, true);
  }

  private reconcile(page: readonly Notification[]): void {
    const byId = new Map(page.map((n) => [n.id, n]));
    // Read state comes from the server for the items it returned.
    this._items.update((items) => items.map((i) => byId.get(i.id) ?? i));
    // Items the stream missed: newest last so the burst order stays natural.
    const missed = page.filter((n) => !this.known.has(n.id)).sort((a, b) => -newestFirst(a, b));
    for (const n of missed) this.receive(n, false);
  }

  private schedulePoll(delay?: number): void {
    if (!this._workspaceId()) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const next =
      delay ??
      (this.hub.state() === 'live'
        ? RECONCILE_MS
        : this._hidden()
          ? POLL_HIDDEN_MS
          : POLL_VISIBLE_MS);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.refresh();
    }, next);
  }

  private onVisible(): void {
    if (!this._workspaceId()) return;
    this.desktop.refresh();
    // Back in front: catch up at once unless the stream is live and the list is fresh.
    const stale = Date.now() - this.lastFetchAt > POLL_VISIBLE_MS;
    if (this.hub.state() !== 'live' || stale) this.schedulePoll(0);
  }

  // --- helpers ---------------------------------------------------------------------------

  private syncViewing(): void {
    const match = TICKET_URL.exec(this.router.url);
    const ticketId = match?.[1] ?? null;
    if (ticketId === this._viewingTicket()) return;
    this._viewingTicket.set(ticketId);
    if (ticketId && this._workspaceId()) void this.markTicketRead(ticketId);
  }

  private viewing(ticketId: string): boolean {
    return this._viewingTicket() === ticketId && !this._hidden();
  }

  private setRead(match: (n: Notification) => boolean): void {
    const now = new Date().toISOString();
    let changed = 0;
    this._items.update((items) =>
      items.map((i) => {
        if (i.readAt !== null || !match(i)) return i;
        changed++;
        return { ...i, readAt: now };
      }),
    );
    if (changed) this._unread.update((u) => Math.max(0, u - changed));
  }

  private snapshot(): { items: readonly Notification[]; unread: number } {
    return { items: this._items(), unread: this._unread() };
  }

  private restore(s: { items: readonly Notification[]; unread: number }): void {
    const unreadBefore = new Map(s.items.map((i) => [i.id, i.readAt]));
    this._items.update((items) =>
      items.map((i) =>
        unreadBefore.has(i.id) ? { ...i, readAt: unreadBefore.get(i.id) ?? null } : i,
      ),
    );
    this._unread.set(s.unread);
  }

  private remember(id: string): void {
    this.known.add(id);
    if (this.known.size > KNOWN_LIMIT) {
      const oldest = this.known.values().next().value;
      if (oldest !== undefined) this.known.delete(oldest);
    }
  }

  private readMark(): number {
    const ws = this._workspaceId();
    const userId = this.userId;
    if (!ws || !userId) return this.memoryMark;
    const stored = Number(this.store.get(announcedKey(userId, ws)) ?? 0);
    return Math.max(this.memoryMark, Number.isFinite(stored) ? stored : 0);
  }

  private raiseMark(at: number): void {
    const ws = this._workspaceId();
    const userId = this.userId;
    const next = Math.max(this.readMark(), at);
    this.memoryMark = next;
    if (ws && userId && next > 0) this.store.set(announcedKey(userId, ws), String(next));
  }

  private observeTitle(): void {
    const head = this.doc.head as HTMLHeadElement | null;
    const Observer = this.doc.defaultView?.MutationObserver;
    if (!head || !Observer) return;
    // The router sets the title on every navigation; keep the prefix while it applies.
    this.titleObserver = new Observer(() => {
      this.applyTitle();
    });
    this.titleObserver.observe(head, { childList: true, subtree: true, characterData: true });
  }

  private applyTitle(): void {
    const base = this.doc.title.replace(TITLE_PREFIX, '');
    const n = this._unread();
    const want =
      this._workspaceId() && this._hidden() && n > 0 ? `(${badgeLabel(n)}) ${base}` : base;
    if (this.doc.title !== want) this.doc.title = want;
  }
}
