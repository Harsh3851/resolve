import { A11yModule } from '@angular/cdk/a11y';
import { Overlay, OverlayConfig, type OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  type TemplateRef,
  ViewContainerRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  type Notification,
  type NotificationType,
  notificationDetail,
  notificationTitle,
} from '@resolve/shared';
import { NavigationStart, Router } from '@angular/router';
import { filter } from 'rxjs';
import { formatDateTime, formatRelative } from '../../core/format/date';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';
import { type NotificationCentre, badgeLabel } from './notification-centre';

export const TYPE_ICONS: Record<NotificationType, IconName> = {
  ticket_created: 'ticket',
  customer_reply: 'reply',
  ai_handover: 'bot',
  ticket_assigned: 'user',
  sla_breached: 'timer',
};

/** Same breakpoint as the shell's mobile layout: the list becomes a full-width sheet. */
const MOBILE_QUERY = '(max-width: 47.99rem)';

interface Row {
  readonly n: Notification;
  readonly icon: IconName;
  readonly title: string;
  readonly detail: string;
  readonly when: string;
  readonly whenTitle: string;
}

/**
 * Topbar bell (ADR-0024): the unread count (99+ cap) and a dropdown of the member's feed.
 * The dropdown is a CDK overlay dialog: focus moves in and is trapped, arrow keys, Home and
 * End move between items, Esc or a click outside closes it and focus returns to the bell.
 */
@Component({
  selector: 'rs-notification-bell',
  imports: [A11yModule, IconComponent],
  templateUrl: './notification-bell.component.html',
  styleUrl: './notification-bell.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotificationBellComponent {
  readonly centre = input.required<NotificationCentre>();

  private readonly overlay = inject(Overlay);
  private readonly vcr = inject(ViewContainerRef);
  private readonly doc = inject(DOCUMENT);
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');
  private readonly panel = viewChild.required<TemplateRef<unknown>>('panel');
  private ref: OverlayRef | null = null;

  protected readonly open = signal(false);
  /** Full-width sheet under the topbar on small screens. */
  protected readonly sheet = signal(false);
  /** Re-renders relative times while the list is open. */
  private readonly now = signal(Date.now());
  private clock: ReturnType<typeof setInterval> | null = null;

  protected readonly unread = computed(() => this.centre().unread());
  protected readonly badge = computed(() => badgeLabel(this.unread()));
  protected readonly label = computed(() => {
    const n = this.unread();
    if (n === 0) return 'Notifications';
    return `Notifications, ${n > 99 ? 'more than 99' : String(n)} unread`;
  });
  protected readonly rows = computed<readonly Row[]>(() => {
    const now = this.now();
    return this.centre()
      .items()
      .map((n) => ({
        n,
        icon: TYPE_ICONS[n.type],
        title: notificationTitle(n),
        detail: notificationDetail(n),
        when: formatRelative(n.createdAt, now),
        whenTitle: formatDateTime(n.createdAt),
      }));
  });

  constructor() {
    // A burst toast's "Open" shows the list.
    let seen: number | null = null;
    effect(() => {
      const requests = this.centre().panelRequests();
      if (seen === null) {
        seen = requests;
        return;
      }
      if (requests === seen) return;
      seen = requests;
      untracked(() => {
        this.show();
      });
    });
    // Any navigation (a keyboard shortcut, the back button, a link elsewhere) closes the list,
    // and so does crossing the mobile breakpoint (the dropdown and the sheet differ).
    const nav = inject(Router)
      .events.pipe(filter((e) => e instanceof NavigationStart))
      .subscribe(() => {
        this.close(false);
      });
    const query = this.doc.defaultView?.matchMedia(MOBILE_QUERY);
    const onBreakpoint = (): void => {
      if (this.ref && query && query.matches !== this.sheet()) this.close(false);
    };
    query?.addEventListener('change', onBreakpoint);
    inject(DestroyRef).onDestroy(() => {
      nav.unsubscribe();
      query?.removeEventListener('change', onBreakpoint);
      this.close(false);
    });
  }

  protected toggle(): void {
    if (this.open()) this.close(true);
    else this.show();
  }

  show(): void {
    if (this.ref) return;
    const mobile = this.doc.defaultView?.matchMedia(MOBILE_QUERY).matches ?? false;
    this.sheet.set(mobile);
    const position = mobile
      ? this.overlay.position().global().top('var(--rs-topbar-height)').left('0')
      : this.overlay
          .position()
          .flexibleConnectedTo(this.trigger())
          .withPush(true)
          .withViewportMargin(8)
          .withPositions([
            { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 6 },
            { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -6 },
          ]);
    this.ref = this.overlay.create(
      Object.assign(new OverlayConfig(), {
        positionStrategy: position,
        scrollStrategy: this.overlay.scrollStrategies.reposition(),
        hasBackdrop: true,
        backdropClass: mobile ? 'rs-backdrop' : 'cdk-overlay-transparent-backdrop',
        panelClass: 'rs-notifications-pane',
      }),
    );
    this.ref.backdropClick().subscribe(() => {
      this.close(true);
    });
    this.ref.keydownEvents().subscribe((e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close(true);
      }
    });
    this.ref.attach(new TemplatePortal(this.panel(), this.vcr));
    this.open.set(true);
    this.now.set(Date.now());
    this.clock = setInterval(() => {
      this.now.set(Date.now());
    }, 30_000);
  }

  close(restoreFocus: boolean): void {
    if (!this.ref) return;
    this.ref.dispose();
    this.ref = null;
    this.open.set(false);
    if (this.clock) clearInterval(this.clock);
    this.clock = null;
    if (restoreFocus) this.trigger().nativeElement.focus();
  }

  protected select(row: Row): void {
    this.close(false);
    this.centre().open(row.n);
  }

  protected markAll(): void {
    void this.centre().markAllRead();
  }

  protected retry(): void {
    this.centre().retry();
  }

  protected loadMore(): void {
    void this.centre().loadMore();
  }

  /** Arrow keys, Home and End move between items (Tab still reaches the header and footer). */
  protected onListKeydown(event: KeyboardEvent): void {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    const list = event.currentTarget as HTMLElement;
    const items = Array.from(list.querySelectorAll<HTMLElement>('[data-notification]'));
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(this.doc.activeElement as HTMLElement);
    const last = items.length - 1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? last
          : event.key === 'ArrowDown'
            ? index < 0 || index === last
              ? 0
              : index + 1
            : index <= 0
              ? last
              : index - 1;
    items[next]?.focus();
  }
}
