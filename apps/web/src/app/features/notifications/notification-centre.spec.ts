import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed, discardPeriodicTasks, fakeAsync, tick } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { type NotificationListResponse } from '@resolve/shared';
import { Subject } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';
import { ToastService } from '../../ui/toast/toast.service';
import { DesktopNotifications } from './desktop-notifications';
import {
  ANNOUNCE_BURST_MS,
  HIDDEN_CLAIM_DELAY_MS,
  NotificationCentre,
  POLL_VISIBLE_MS,
  RECONCILE_MS,
  announcedKey,
  announcement,
  badgeLabel,
  desktopAnnouncement,
  neutralTitle,
} from './notification-centre';
import { notificationPrefKey } from './notification-preferences';
import { NotificationSound } from './notification-sound';
import { NotificationsApi } from './notifications-api';
import {
  FakeApi,
  FakeHub,
  USER,
  WS,
  created,
  makeNotification,
  page,
} from './notification-fixtures.spec';

@Component({ template: '', changeDetection: ChangeDetectionStrategy.OnPush })
class BlankComponent {}

interface Shown {
  title: string;
  description?: string;
  action?: { label: string; run: () => void };
}

describe('NotificationCentre', () => {
  let hub: FakeHub;
  let api: FakeApi;
  let shown: Shown[];
  let errors: string[];
  let chimes: number;
  let desktopShown: { title: string; body: string; tag: string; onClick: () => void }[];
  let visibility: DocumentVisibilityState;

  const setHidden = (hidden: boolean): void => {
    visibility = hidden ? 'hidden' : 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  };

  const clearStorage = (): void => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('rs.notifications.')) localStorage.removeItem(key);
    }
  };

  beforeEach(() => {
    clearStorage();
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    hub = new FakeHub();
    api = new FakeApi();
    shown = [];
    errors = [];
    chimes = 0;
    desktopShown = [];
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'tickets/:id', component: BlankComponent },
          { path: '**', component: BlankComponent },
        ]),
        { provide: WorkspaceEvents, useValue: hub },
        { provide: NotificationsApi, useValue: api },
        { provide: AuthService, useValue: { user: signal({ id: USER }) } },
        {
          provide: ToastService,
          useValue: {
            show: (title: string, options: Omit<Shown, 'title'> = {}) => {
              shown.push({ title, ...options });
              return shown.length;
            },
            error: (title: string) => {
              errors.push(title);
              return 0;
            },
          },
        },
        {
          provide: NotificationSound,
          useValue: {
            play: () => {
              chimes++;
              return true;
            },
            armUnlock: () => undefined,
          },
        },
        {
          provide: DesktopNotifications,
          useValue: {
            show: (a: { title: string; body: string; tag: string; onClick: () => void }) => {
              desktopShown.push(a);
              return true;
            },
            refresh: () => undefined,
          },
        },
      ],
    });
  });

  afterEach(() => {
    TestBed.inject(NotificationCentre).stop();
    delete (document as { visibilityState?: unknown }).visibilityState;
    document.title = 'Resolve';
    clearStorage();
  });

  /** Stops the centre (its poll timer) so fakeAsync ends with an empty queue. */
  function finish(): void {
    TestBed.inject(NotificationCentre).stop();
    discardPeriodicTasks();
  }

  function started(first = page([])): NotificationCentre {
    api.lists.push(first);
    const centre = TestBed.inject(NotificationCentre);
    centre.start(WS, USER);
    tick();
    return centre;
  }

  it('caps the badge at 99+ and words bursts', () => {
    expect(badgeLabel(7)).toBe('7');
    expect(badgeLabel(99)).toBe('99');
    expect(badgeLabel(100)).toBe('99+');
    const tickets = [makeNotification(1), makeNotification(2), makeNotification(3)];
    expect(announcement(tickets).title).toBe('3 new tickets');
    expect(announcement([...tickets, makeNotification(4, { type: 'sla_breached' })]).title).toBe(
      '4 new notifications',
    );
    expect(announcement([tickets[0] ?? makeNotification(1)])).toEqual({
      title: 'New ticket #1 from Website visitor',
      description: 'Snippet 1',
    });
  });

  it('primes from the first load without announcing it, then toasts a live arrival once', fakeAsync(() => {
    const centre = started(page([makeNotification(1), makeNotification(2)], 2));
    expect(centre.status()).toBe('ready');
    expect(centre.items().map((n) => n.ticketNumber)).toEqual([2, 1]);
    expect(centre.unread()).toBe(2);
    tick(ANNOUNCE_BURST_MS);
    expect(shown).toEqual([]);
    expect(centre.arrival()).toBe(0);

    const fresh = makeNotification(5);
    hub.subject.next(created(fresh));
    hub.subject.next(created(fresh)); // replayed after a reconnect
    expect(centre.unread()).toBe(3);
    expect(centre.arrival()).toBe(1);
    tick(ANNOUNCE_BURST_MS);
    expect(shown.length).toBe(1);
    expect(shown[0]?.title).toBe('New ticket #5 from Website visitor');
    expect(shown[0]?.action?.label).toBe('Open');
    expect(JSON.parse(localStorage.getItem(announcedKey(USER, WS)) ?? '[]')).toContain(fresh.id);
    finish();
  }));

  it('batches a burst into one toast whose Open shows the list', fakeAsync(() => {
    const centre = started();
    for (const n of [3, 4, 5])
      hub.subject.next(
        created(makeNotification(n, { ticketId: `6741${String(n).padStart(20, '0')}` })),
      );
    tick(ANNOUNCE_BURST_MS);
    expect(shown.length).toBe(1);
    expect(shown[0]?.title).toBe('3 new tickets');
    expect(shown[0]?.description).toBe('New ticket #5 from Website visitor and 2 more');
    shown[0]?.action?.run();
    expect(centre.panelRequests()).toBe(1);
    finish();
  }));

  it('never re-announces after a reload: the shared list already has it', fakeAsync(() => {
    const old = makeNotification(4);
    localStorage.setItem(announcedKey(USER, WS), JSON.stringify([old.id]));
    // The stream connects before the first load answers and replays the item.
    api.lists.push(page([old], 1));
    const centre = TestBed.inject(NotificationCentre);
    centre.start(WS, USER);
    hub.subject.next(created(old));
    tick(ANNOUNCE_BURST_MS * 3);
    expect(centre.items().length).toBe(1);
    expect(centre.unread()).toBe(1);
    expect(shown).toEqual([]);
    finish();
  }));

  it('leaves the toast to the tab that claimed it first, but still counts it', fakeAsync(() => {
    const centre = started();
    const fresh = makeNotification(6);
    hub.subject.next(created(fresh));
    // Another tab announced it meanwhile and added it to the shared list.
    localStorage.setItem(announcedKey(USER, WS), JSON.stringify([fresh.id]));
    tick(ANNOUNCE_BURST_MS);
    expect(shown).toEqual([]);
    expect(centre.unread()).toBe(1);
    finish();
  }));

  it('a background tab waits so a visible tab announces first', fakeAsync(() => {
    started();
    setHidden(true);
    hub.subject.next(created(makeNotification(7)));
    tick(ANNOUNCE_BURST_MS);
    expect(shown).toEqual([]);
    tick(HIDDEN_CLAIM_DELAY_MS);
    expect(shown.length).toBe(1);
    finish();
  }));

  it('marks the ticket on screen read instead of announcing it', fakeAsync(() => {
    const router = TestBed.inject(Router);
    const fresh = makeNotification(8);
    const centre = started();
    void router.navigateByUrl(`/tickets/${fresh.ticketId}`);
    tick();
    api.marks = [];
    hub.subject.next(created(fresh));
    tick(ANNOUNCE_BURST_MS);
    expect(shown).toEqual([]);
    expect(centre.arrival()).toBe(0);
    expect(api.marks).toEqual([`ticket:${fresh.ticketId}`]);
    expect(centre.items()[0]?.readAt).not.toBeNull();
    finish();
  }));

  it('opening a ticket marks its notifications read on the server', fakeAsync(() => {
    const item = makeNotification(9);
    const centre = started(page([item], 1));
    void TestBed.inject(Router).navigateByUrl(`/tickets/${item.ticketId}`);
    tick();
    expect(api.marks).toEqual([`ticket:${item.ticketId}`]);
    expect(centre.unread()).toBe(0);
    // Nothing unread: opening another ticket sends nothing.
    void TestBed.inject(Router).navigateByUrl(`/tickets/${makeNotification(10).ticketId}`);
    tick();
    expect(api.marks.length).toBe(1);
    finish();
  }));

  it('applies read receipts from other tabs and devices', fakeAsync(() => {
    const a = makeNotification(1);
    const b = makeNotification(2, { ticketId: `6742${'0'.repeat(20)}` });
    const centre = started(page([a, b], 2));
    hub.subject.next({
      kind: 'event',
      type: 'notification.read',
      data: { scope: 'one', id: a.id, ticketId: null, unreadCount: 1 },
      actor: { type: 'user', id: USER },
      seq: 50,
    });
    expect(centre.items().find((n) => n.id === a.id)?.readAt).not.toBeNull();
    expect(centre.unread()).toBe(1);
    hub.subject.next({
      kind: 'event',
      type: 'notification.read',
      data: { scope: 'all', id: null, ticketId: null, unreadCount: 0 },
      actor: { type: 'user', id: USER },
      seq: 51,
    });
    expect(centre.items().every((n) => n.readAt !== null)).toBeTrue();
    expect(centre.unread()).toBe(0);
    finish();
  }));

  it('falls back to polling while the stream is down and announces what it finds', fakeAsync(() => {
    hub.state.set('reconnecting');
    const centre = started(page([makeNotification(1)], 1));
    api.lists.push(page([makeNotification(11), makeNotification(1)], 2));
    tick(POLL_VISIBLE_MS);
    expect(api.listCalls.length).toBe(2);
    expect(centre.items().length).toBe(2);
    expect(centre.unread()).toBe(2);
    tick(ANNOUNCE_BURST_MS);
    expect(shown.map((s) => s.title)).toEqual(['New ticket #11 from Website visitor']);
    finish();
  }));

  it('reconciles on a stream reset', fakeAsync(() => {
    started();
    api.lists.push(page([], 0));
    hub.subject.next({ kind: 'reset' });
    tick();
    expect(api.listCalls.length).toBe(2);
    finish();
  }));

  it('shows the load error and retries on request', fakeAsync(() => {
    api.lists.push(new Error('down'));
    const centre = TestBed.inject(NotificationCentre);
    centre.start(WS, USER);
    tick();
    expect(centre.status()).toBe('error');
    // Live arrivals wait for the baseline instead of being announced blind.
    hub.subject.next(created(makeNotification(12)));
    tick(ANNOUNCE_BURST_MS);
    expect(shown).toEqual([]);
    api.lists.push(page([makeNotification(3)], 1));
    centre.retry();
    tick();
    expect(centre.status()).toBe('ready');
    expect(centre.items().map((n) => n.ticketNumber)).toEqual([12, 3]);
    tick(ANNOUNCE_BURST_MS);
    expect(shown.length).toBe(1);
    finish();
  }));

  it('marks all read optimistically and rolls back with an error toast on failure', fakeAsync(() => {
    const centre = started(page([makeNotification(1), makeNotification(2)], 2));
    api.failMarks = true;
    void centre.markAllRead();
    tick();
    expect(centre.unread()).toBe(2);
    expect(centre.items().every((n) => n.readAt === null)).toBeTrue();
    expect(errors).toEqual(['Could not mark notifications as read']);
    api.failMarks = false;
    void centre.markAllRead();
    tick();
    expect(centre.unread()).toBe(0);
    expect(api.marks).toEqual(['all', 'all']);
    finish();
  }));

  it('open() marks one read and navigates to its ticket', fakeAsync(() => {
    const item = makeNotification(13);
    const centre = started(page([item], 1));
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    centre.open(item);
    tick();
    expect(api.marks).toEqual([`one:${item.id}`]);
    expect(navigate).toHaveBeenCalledWith(['/tickets', item.ticketId]);
    expect(centre.unread()).toBe(0);
    finish();
  }));

  it('prefixes the title with the unread count only while the tab is hidden', async () => {
    const settle = () => new Promise((r) => setTimeout(r, 0));
    document.title = 'Analytics · Resolve';
    api.lists.push(page([makeNotification(1)], 1));
    const centre = TestBed.inject(NotificationCentre);
    centre.start(WS, USER);
    await settle();
    TestBed.flushEffects();
    expect(centre.unread()).toBe(1);
    expect(document.title).toBe('Analytics · Resolve');
    setHidden(true);
    TestBed.flushEffects();
    expect(document.title).toBe('(1) Analytics · Resolve');
    // A navigation sets a new title; the prefix comes back (MutationObserver).
    document.title = 'Inbox · Resolve';
    await settle();
    expect(document.title).toBe('(1) Inbox · Resolve');
    setHidden(false);
    TestBed.flushEffects();
    expect(document.title).toBe('Inbox · Resolve');
    centre.stop();
  });

  it('chimes and shows a desktop alert only when opted in, the desktop one only when hidden', fakeAsync(() => {
    started();
    hub.subject.next(created(makeNotification(14)));
    tick(ANNOUNCE_BURST_MS);
    expect(chimes).toBe(0);
    expect(desktopShown).toEqual([]);

    localStorage.setItem(notificationPrefKey(USER, 'sound'), 'on');
    localStorage.setItem(notificationPrefKey(USER, 'desktop'), 'on');
    window.dispatchEvent(new StorageEvent('storage', { key: notificationPrefKey(USER, 'sound') }));
    hub.subject.next(created(makeNotification(15)));
    tick(ANNOUNCE_BURST_MS);
    expect(chimes).toBe(1);
    expect(desktopShown).toEqual([]); // visible: the toast is enough

    setHidden(true);
    hub.subject.next(created(makeNotification(16)));
    tick(ANNOUNCE_BURST_MS + HIDDEN_CLAIM_DELAY_MS);
    expect(desktopShown.length).toBe(1);
    // Neutral by default: nothing about the customer or the message on a system notification.
    expect(desktopShown[0]).toEqual(
      jasmine.objectContaining({ title: 'New ticket #16', body: '' }),
    );
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    desktopShown[0]?.onClick();
    expect(navigate).toHaveBeenCalledWith(['/tickets', makeNotification(16).ticketId]);

    // With previews on, the same text as the toast.
    localStorage.setItem(notificationPrefKey(USER, 'preview'), 'on');
    window.dispatchEvent(
      new StorageEvent('storage', { key: notificationPrefKey(USER, 'preview') }),
    );
    hub.subject.next(created(makeNotification(18)));
    tick(ANNOUNCE_BURST_MS + HIDDEN_CLAIM_DELAY_MS);
    expect(desktopShown[1]).toEqual(
      jasmine.objectContaining({
        title: 'New ticket #18 from Website visitor',
        body: 'Snippet 18',
      }),
    );
    finish();
  }));

  it('desktop text names only what happened unless previews are on', () => {
    const reply = makeNotification(3, { type: 'customer_reply', actorLabel: 'Casey' });
    expect(desktopAnnouncement([reply], false)).toEqual({ title: 'New reply on #3', body: '' });
    expect(desktopAnnouncement([reply, makeNotification(4)], false)).toEqual({
      title: '2 new notifications',
      body: '',
    });
    expect(desktopAnnouncement([reply], true)).toEqual({
      title: 'New reply on #3 from Casey',
      body: 'Snippet 3',
    });
    expect(neutralTitle(makeNotification(9, { type: 'sla_breached' }))).toBe('SLA breached on #9');
    expect(neutralTitle(makeNotification(9, { type: 'ai_handover' }))).toBe('#9 needs a person');
  });

  it('a deep link or reload onto a ticket reads its notifications once the feed is known', fakeAsync(() => {
    const item = makeNotification(9);
    document.title = 'Ticket · Resolve';
    void TestBed.inject(Router).navigateByUrl(`/tickets/${item.ticketId}`);
    tick();
    api.unreadAfterMark = 1;
    const centre = started(page([item, makeNotification(10)], 2));
    expect(api.marks).toEqual([`ticket:${item.ticketId}`]);
    expect(centre.items().find((n) => n.id === item.id)?.readAt).not.toBeNull();
    expect(centre.unread()).toBe(1);
    finish();
  }));

  it('items found by polling for the ticket on screen are read, not announced', fakeAsync(() => {
    hub.state.set('reconnecting');
    const fresh = makeNotification(19);
    void TestBed.inject(Router).navigateByUrl(`/tickets/${fresh.ticketId}`);
    tick();
    const centre = started(page([], 0));
    api.lists.push(page([fresh], 1));
    tick(POLL_VISIBLE_MS);
    tick(ANNOUNCE_BURST_MS);
    expect(api.marks).toEqual([`ticket:${fresh.ticketId}`]);
    expect(shown).toEqual([]);
    expect(centre.items()[0]?.readAt).not.toBeNull();
    finish();
  }));

  it('starts polling as soon as the stream drops and reconciles once when it is back', fakeAsync(() => {
    started();
    expect(api.listCalls.length).toBe(1);
    hub.state.set('reconnecting');
    TestBed.flushEffects();
    tick(POLL_VISIBLE_MS);
    expect(api.listCalls.length).toBe(2);
    tick(POLL_VISIBLE_MS);
    expect(api.listCalls.length).toBe(3);
    // Back: one catch-up fetch (receipts are never replayed), then only the slow reconcile.
    hub.state.set('live');
    TestBed.flushEffects();
    tick();
    expect(api.listCalls.length).toBe(4);
    tick(POLL_VISIBLE_MS * 3);
    expect(api.listCalls.length).toBe(4);
    tick(RECONCILE_MS);
    expect(api.listCalls.length).toBe(5);
    finish();
  }));

  it('announces a retried item even though it is older than what was announced before', fakeAsync(() => {
    started(page([makeNotification(40)], 1));
    // A re-run job keeps its event time: older than the newest item, yet never announced.
    hub.subject.next(created(makeNotification(21)));
    tick(ANNOUNCE_BURST_MS);
    expect(shown.map((t) => t.title)).toEqual(['New ticket #21 from Website visitor']);
    finish();
  }));

  it('the unread count keeps live arrivals that the feed answer predates', fakeAsync(() => {
    const first = new Subject<NotificationListResponse>();
    api.lists.push(first);
    const centre = TestBed.inject(NotificationCentre);
    centre.start(WS, USER);
    // Arrives before the first answer, which was counted without it.
    hub.subject.next(created(makeNotification(22)));
    first.next(page([makeNotification(1)], 1));
    first.complete();
    tick();
    expect(centre.unread()).toBe(2);
    // Same while primed: a reconcile in flight when a new item arrives.
    const second = new Subject<NotificationListResponse>();
    api.lists.push(second);
    hub.subject.next({ kind: 'reset' });
    tick();
    hub.subject.next(created(makeNotification(23)));
    expect(centre.unread()).toBe(3);
    second.next(page([makeNotification(22), makeNotification(1)], 2));
    second.complete();
    tick();
    expect(centre.unread()).toBe(3);
    finish();
  }));

  it('drops items the server no longer has: on reconcile and when marking one answers 404', fakeAsync(() => {
    const a = makeNotification(1);
    const b = makeNotification(2);
    const c = makeNotification(3);
    const centre = started(page([c, b, a], 3));
    api.lists.push(page([c, a], 2));
    hub.subject.next({ kind: 'reset' });
    tick();
    expect(centre.items().map((n) => n.id)).toEqual([c.id, a.id]);
    api.goneMarks = true;
    api.lists.push(page([a], 1));
    void centre.markRead(c);
    tick();
    expect(centre.items().map((n) => n.id)).toEqual([a.id]);
    finish();
  }));

  it('a late toast click after a workspace switch does nothing', fakeAsync(() => {
    const centre = started();
    hub.subject.next(created(makeNotification(24)));
    tick(ANNOUNCE_BURST_MS);
    expect(shown.length).toBe(1);
    api.lists.push(page([]));
    centre.start('01JDQZ0000000000000000000X', USER);
    tick();
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    shown[0]?.action?.run();
    expect(navigate).not.toHaveBeenCalled();
    expect(api.marks).toEqual([]);
    finish();
  }));

  it('keeps feeds apart per member and workspace and stops cleanly', fakeAsync(() => {
    const centre = started(page([makeNotification(1)], 1));
    centre.stop();
    expect(centre.items()).toEqual([]);
    expect(centre.unread()).toBe(0);
    expect(centre.active()).toBeFalse();
    // Events after stop are ignored (the subscription is gone).
    hub.subject.next(created(makeNotification(17)));
    tick(ANNOUNCE_BURST_MS);
    expect(shown).toEqual([]);
    // Another member has their own mark.
    expect(announcedKey(USER, WS)).not.toBe(announcedKey('01JDQZ00000000000000000U02', WS));
    finish();
  }));

  it('loads older pages without announcing them', fakeAsync(() => {
    api.lists.push({
      notifications: [makeNotification(30)],
      unreadCount: 3,
      nextBefore: makeNotification(30).id,
    });
    const centre = TestBed.inject(NotificationCentre);
    centre.start(WS, USER);
    tick();
    expect(centre.hasMore()).toBeTrue();
    api.lists.push({
      notifications: [makeNotification(20), makeNotification(21)],
      unreadCount: 3,
      nextBefore: null,
    });
    void centre.loadMore();
    tick(ANNOUNCE_BURST_MS);
    expect(api.listCalls[1]).toEqual({ before: makeNotification(30).id, limit: 20 });
    expect(centre.items().map((n) => n.ticketNumber)).toEqual([30, 21, 20]);
    expect(centre.hasMore()).toBeFalse();
    expect(shown).toEqual([]);
    finish();
  }));
});
