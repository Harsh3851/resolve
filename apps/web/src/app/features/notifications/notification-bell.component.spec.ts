import { OverlayContainer } from '@angular/cdk/overlay';
import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { Router, provideRouter } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { type Notification } from '@resolve/shared';
import { NotificationBellComponent } from './notification-bell.component';
import { type FeedStatus } from './notification-centre';
import { makeNotification } from './notification-fixtures.spec';

/** The parts of the centre the bell reads, driven by the test. */
function fakeCentre() {
  const items = signal<readonly Notification[]>([]);
  const unread = signal(0);
  const status = signal<FeedStatus>('ready');
  const nextBefore = signal<string | null>(null);
  const panelRequests = signal(0);
  const calls: string[] = [];
  const centre = {
    items,
    unread,
    status,
    loadingMore: signal(false),
    hasMore: computed(() => nextBefore() !== null),
    panelRequests,
    open: (n: Notification) => calls.push(`open:${String(n.ticketNumber)}`),
    markAllRead: () => {
      calls.push('all');
      return Promise.resolve();
    },
    retry: () => calls.push('retry'),
    loadMore: () => {
      calls.push('more');
      return Promise.resolve();
    },
  };
  return { centre, items, unread, status, nextBefore, panelRequests, calls };
}

/** The element, or a failed test naming the selector. */
function find(root: ParentNode, selector: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
}

describe('NotificationBellComponent', () => {
  function setup() {
    const fake = fakeCentre();
    const fixture = TestBed.createComponent(NotificationBellComponent);
    fixture.componentRef.setInput('centre', fake.centre);
    fixture.detectChanges();
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    const host = fixture.nativeElement as HTMLElement;
    const trigger = find(host, '[data-testid="notification-bell"]') as HTMLButtonElement;
    const render = () => {
      fixture.detectChanges();
    };
    return { ...fake, fixture, host, overlay, trigger, render };
  }

  afterEach(() => {
    TestBed.inject(OverlayContainer).ngOnDestroy();
  });

  const key = (el: Element, k: string) => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  };

  it('labels the bell with the unread count and caps the badge at 99+', () => {
    const t = setup();
    expect(t.trigger.getAttribute('aria-label')).toBe('Notifications');
    expect(t.host.querySelector('[data-testid="notification-badge"]')).toBeNull();
    t.unread.set(3);
    t.render();
    expect(t.trigger.getAttribute('aria-label')).toBe('Notifications, 3 unread');
    t.unread.set(250);
    t.render();
    const badge = t.host.querySelector('[data-testid="notification-badge"]');
    expect(badge?.textContent?.trim()).toBe('99+');
    expect(badge?.getAttribute('aria-hidden')).toBe('true');
    expect(t.trigger.getAttribute('aria-label')).toBe('Notifications, more than 99 unread');
  });

  it('opens an accessible dialog listing items, with unread dots and per-type icons', () => {
    const t = setup();
    t.items.set([
      makeNotification(2, { type: 'customer_reply', actorLabel: 'Ann' }),
      makeNotification(1, { readAt: '2026-12-03T10:05:00.000Z' }),
    ]);
    t.unread.set(1);
    t.trigger.click();
    t.render();
    expect(t.trigger.getAttribute('aria-expanded')).toBe('true');
    const dialog = t.overlay.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-labelledby')).toBe('rs-notifications-heading');
    const items = t.overlay.querySelectorAll('[data-testid="notification-item"]');
    expect(items.length).toBe(2);
    expect(items[0]?.textContent).toContain('New reply on #2 from Ann');
    expect(items[0]?.classList).toContain('unread');
    expect(items[0]?.textContent).toContain('Unread:');
    expect(items[1]?.classList).not.toContain('unread');
    expect(items[0]?.querySelector('[data-type="customer_reply"]')).not.toBeNull();
    expect(t.overlay.querySelector('[data-testid="notification-mark-all"]')).not.toBeNull();
  });

  it('moves between items with the arrow keys, Home and End', () => {
    const t = setup();
    t.items.set([makeNotification(3), makeNotification(2), makeNotification(1)]);
    t.trigger.click();
    t.render();
    const items = Array.from(
      t.overlay.querySelectorAll<HTMLElement>('[data-testid="notification-item"]'),
    );
    const at = (list: HTMLElement[], i: number): HTMLElement => {
      const el = list[i];
      if (!el) throw new Error(`missing item ${String(i)}`);
      return el;
    };
    at(items, 0).focus();
    key(at(items, 0), 'ArrowDown');
    expect(document.activeElement).toBe(at(items, 1));
    key(at(items, 1), 'End');
    expect(document.activeElement).toBe(at(items, 2));
    key(at(items, 2), 'ArrowDown'); // wraps
    expect(document.activeElement).toBe(at(items, 0));
    key(at(items, 0), 'ArrowUp'); // wraps back
    expect(document.activeElement).toBe(at(items, 2));
    key(at(items, 2), 'Home');
    expect(document.activeElement).toBe(at(items, 0));
  });

  it('closes on Escape and returns focus to the bell', () => {
    const t = setup();
    t.trigger.click();
    t.render();
    const panel = find(t.overlay, '[role="dialog"]');
    key(panel, 'Escape');
    t.render();
    expect(t.overlay.querySelector('[role="dialog"]')).toBeNull();
    expect(t.trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(t.trigger);
  });

  it('closes on any navigation (keyboard shortcuts included) and when crossing the breakpoint', async () => {
    @Component({ template: '', changeDetection: ChangeDetectionStrategy.OnPush })
    class BlankComponent {}
    TestBed.configureTestingModule({
      providers: [provideRouter([{ path: '**', component: BlankComponent }])],
    });
    const listeners: (() => void)[] = [];
    const media = {
      matches: false,
      addEventListener: (_t: string, fn: () => void) => listeners.push(fn),
      removeEventListener: () => undefined,
    };
    spyOn(window, 'matchMedia').and.returnValue(media as unknown as MediaQueryList);
    const t = setup();
    t.trigger.click();
    t.render();
    expect(t.overlay.querySelector('[role="dialog"]')).not.toBeNull();
    await TestBed.inject(Router).navigateByUrl('/analytics');
    t.render();
    expect(t.overlay.querySelector('[role="dialog"]')).toBeNull();

    t.trigger.click();
    t.render();
    expect(t.overlay.querySelector('[role="dialog"]')).not.toBeNull();
    // Resized to a phone: the dropdown would be the wrong shape, so it closes.
    media.matches = true;
    for (const fn of listeners) fn();
    t.render();
    expect(t.overlay.querySelector('[role="dialog"]')).toBeNull();
  });

  it('closes on an outside click', () => {
    const t = setup();
    t.trigger.click();
    t.render();
    find(t.overlay, '.cdk-overlay-backdrop').click();
    t.render();
    expect(t.overlay.querySelector('[role="dialog"]')).toBeNull();
  });

  it('clicking an item closes the list and opens it; Mark all read and Show older call the centre', () => {
    const t = setup();
    t.items.set([makeNotification(4)]);
    t.unread.set(1);
    t.nextBefore.set(makeNotification(4).id);
    t.trigger.click();
    t.render();
    find(t.overlay, '[data-testid="notification-mark-all"]').click();
    const older = Array.from(t.overlay.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Show older'),
    );
    older?.click();
    find(t.overlay, '[data-testid="notification-item"]').click();
    t.render();
    expect(t.calls).toEqual(['all', 'more', 'open:4']);
    expect(t.overlay.querySelector('[role="dialog"]')).toBeNull();
  });

  it('shows the empty, loading and error states, without Mark all read when nothing is unread', () => {
    const t = setup();
    t.trigger.click();
    t.render();
    expect(t.overlay.querySelector('[data-testid="notification-empty"]')?.textContent).toContain(
      'You are all caught up',
    );
    expect(t.overlay.querySelector('[data-testid="notification-mark-all"]')).toBeNull();
    t.status.set('loading');
    t.render();
    expect(t.overlay.querySelector('[role="status"]')?.textContent).toContain(
      'Loading notifications',
    );
    t.status.set('error');
    t.render();
    const error = t.overlay.querySelector('[data-testid="notification-error"]');
    expect(error?.getAttribute('role')).toBe('alert');
    find(t.overlay, '[data-testid="notification-error"] button').click();
    expect(t.calls).toEqual(['retry']);
  });

  it('opens when a burst toast asks for the list', () => {
    const t = setup();
    expect(t.overlay.querySelector('[role="dialog"]')).toBeNull();
    t.panelRequests.set(1);
    t.render();
    expect(t.overlay.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
