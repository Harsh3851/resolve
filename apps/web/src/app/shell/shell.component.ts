import { A11yModule, LiveAnnouncer } from '@angular/cdk/a11y';
import { Dialog } from '@angular/cdk/dialog';
import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  type ComponentRef,
  ViewContainerRef,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { type ActivatedRouteSnapshot, NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { ApiStatusService } from '../core/api-status/api-status.service';
import { NetworkStatusService } from '../core/network/network-status.service';
import { SessionTokens } from '../core/auth/session-tokens';
import { ShortcutPreferencesService } from '../core/shortcuts/shortcut-preferences.service';
import { ButtonDirective } from '../ui/button/button.directive';
import { CalloutComponent } from '../ui/callout/callout.component';
import { CommandPaletteService } from './command-palette/command-palette.service';
import { GROUP_LABELS, type NavAlert, type NavCounts, navItemsFor } from './navigation';
import { ShellStateService } from './shell-state.service';
import { SidebarComponent } from './sidebar/sidebar.component';
import { type SessionUser, type UserMenuAction } from './sidebar/user-menu.component';
import { TopbarComponent } from './topbar/topbar.component';
import {
  CREATE_WORKSPACE_ID,
  type WorkspaceSummary,
} from './workspace-switcher/workspace-switcher.component';
import { toAppError } from '../core/api/app-error';
import { VerificationResend } from '../core/identity/verification-resend';
import { AuthService } from '../core/identity/auth.service';
import { ROLE_LABELS } from '../core/identity/roles';
import { ConfirmService } from '../ui/dialog/confirm.service';
import type { TicketCounts } from '../features/tickets/data/ticket-counts';
import type { NotificationCentre } from '../features/notifications/notification-centre';
import type { WorkspaceEvents } from '../core/realtime/workspace-events';
import type { DemoOverlayComponent } from '../features/demo/demo-overlay.component';
import { readDemoSession } from '../features/demo/demo-storage';
import { ToastService } from '../ui/toast/toast.service';

const SEQUENCE_TIMEOUT_MS = 1200;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function deepestTitle(route: ActivatedRouteSnapshot): string | null {
  let r: ActivatedRouteSnapshot | null = route;
  let title: string | null = null;
  while (r) {
    if (typeof r.title === 'string') title = r.title;
    r = r.firstChild;
  }
  return title;
}

/**
 * Application frame: sidebar (docked, collapsible, or a mobile drawer), top bar, connection
 * banners and the routed content. Owns global keyboard shortcuts.
 */
@Component({
  selector: 'rs-shell',
  imports: [
    A11yModule,
    RouterOutlet,
    ButtonDirective,
    CalloutComponent,
    SidebarComponent,
    TopbarComponent,
  ],
  templateUrl: './shell.component.html',
  styleUrl: './shell.component.scss',
  host: { '(document:keydown)': 'onKeydown($event)' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ShellComponent {
  /**
   * Creates the shared, initially empty live region as soon as this layout loads, so later
   * announcements (form results, banners) fill an existing region: reliable across readers.
   */
  private readonly liveRegion = inject(LiveAnnouncer);

  protected readonly state = inject(ShellStateService);
  protected readonly palette = inject(CommandPaletteService);
  protected readonly apiStatus = inject(ApiStatusService);
  protected readonly network = inject(NetworkStatusService);
  private readonly router = inject(Router);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly dialogs = inject(Dialog);
  private readonly shortcuts = inject(ShortcutPreferencesService);
  private readonly main = viewChild.required<ElementRef<HTMLElement>>('main');

  protected readonly auth = inject(AuthService);
  protected readonly tokens = inject(SessionTokens);
  private readonly announcer = inject(LiveAnnouncer);
  protected readonly activeWorkspaceKey = computed(() => [
    this.auth.activeWorkspace()?.id ?? 'none',
  ]);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);

  /**
   * False for someone who left or deleted their last workspace (the auth guard's own test). The
   * shell is then minimal: their account, creating a workspace, the legal pages and signing out.
   * No bell, no event stream, no polling, and no link to a page that needs a workspace.
   */
  protected readonly hasWorkspace = computed(() => this.auth.workspaces().length > 0);

  /** Session-fed slots for the sidebar. */
  protected readonly workspace = computed<WorkspaceSummary | null>(() => {
    const ws = this.auth.activeWorkspace();
    return ws ? { id: ws.id, name: ws.name, plan: ROLE_LABELS[ws.role] } : null;
  });
  protected readonly workspaces = computed<readonly WorkspaceSummary[]>(() =>
    this.auth.workspaces().map((w) => ({ id: w.id, name: w.name, plan: ROLE_LABELS[w.role] })),
  );
  protected readonly user = computed<SessionUser | null>(() => {
    const u = this.auth.user();
    return u ? { name: u.displayName, email: u.email } : null;
  });
  protected readonly resender = new VerificationResend();
  private readonly demoHost = viewChild('demoHost', { read: ViewContainerRef });
  private demoRef: ComponentRef<DemoOverlayComponent> | null = null;
  private demoSeq = 0;

  /** Loaded on demand so the ticket layer stays out of the initial bundle. */
  private readonly ticketCounts = signal<TicketCounts | null>(null);
  /** Nav badges: the inbox shows open + pending tickets, kept fresh by the event stream. */
  protected readonly counts = computed<NavCounts>(() => {
    const c = this.ticketCounts()?.counts();
    return c ? { inbox: c.status.open + c.status.pending } : {};
  });

  /** The tab's realtime hub and the member's notification centre (ADR-0024), loaded on demand. */
  private hub: WorkspaceEvents | null = null;
  protected readonly notifications = signal<NotificationCentre | null>(null);
  private realtimeSeq = 0;
  /** Red dot on the Inbox: unread notifications, pulsing on each real arrival. */
  protected readonly alert = computed<NavAlert | null>(() => {
    const centre = this.notifications();
    return centre ? { unread: centre.unread(), pulse: centre.arrival() } : null;
  });

  protected readonly pageTitle = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => deepestTitle(this.router.routerState.snapshot.root)),
    ),
    { initialValue: deepestTitle(this.router.routerState.snapshot.root) },
  );

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => this.router.url),
    ),
    { initialValue: this.router.url },
  );

  /** Breadcrumb section: the nav group of the current area (tickets live under the inbox). */
  protected readonly section = computed(() => {
    // Without a workspace there are two pages and no areas to group them under.
    if (!this.hasWorkspace()) return null;
    const path = this.url().split(/[?#]/)[0] ?? '';
    const area = path.startsWith('/tickets/') ? '/inbox' : path;
    const item = navItemsFor(true).find((i) => area === i.path || area.startsWith(`${i.path}/`));
    return item ? GROUP_LABELS[item.group] : null;
  });

  protected readonly apiError = computed(() => {
    const s = this.apiStatus.status();
    return s.state === 'offline' && this.network.online() ? s.error : null;
  });

  private pendingGoAt = 0;
  /** Where focus goes when the mobile drawer closes. */
  private drawerRestoreTarget: 'toggle' | 'main' = 'toggle';
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() {
    // M4: after an in-app navigation, move focus to the new page's heading and announce it,
    // so keyboard and screen-reader users know the page changed (not on the first load).
    let previousPath: string | null = null;
    this.router.events
      .pipe(
        filter((e): e is NavigationEnd => e instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((e) => {
        const path = e.urlAfterRedirects.split(/[?#]/)[0] ?? '';
        const changed = previousPath !== null && path !== previousPath;
        previousPath = path;
        if (!changed) return;
        afterNextRender(
          () => {
            this.focusPageHeading();
          },
          { injector: this.injector },
        );
      });

    this.apiStatus.refresh();

    // Re-check the API whenever connectivity comes back.
    let wasOnline = this.network.online();
    effect(() => {
      const online = this.network.online();
      if (online && !wasOnline) {
        untracked(() => {
          this.apiStatus.refresh();
        });
      }
      wasOnline = online;
    });

    // Mobile drawer focus: move into the drawer on open, back to the trigger (or the new page
    // after a navigation) on close. cdkTrapFocus keeps Tab inside while it is open.
    let wasOpen = false;
    effect(() => {
      const open = this.state.drawerOpen();
      if (open === wasOpen) return;
      wasOpen = open;
      setTimeout(() => {
        const root = this.host.nativeElement;
        if (open) {
          root.querySelector<HTMLElement>('#rs-sidebar button, #rs-sidebar a')?.focus();
        } else if (this.drawerRestoreTarget === 'main') {
          this.main().nativeElement.focus();
        } else {
          root.querySelector<HTMLElement>('[data-testid="sidebar-toggle"]')?.focus();
        }
        this.drawerRestoreTarget = 'toggle';
      });
    });

    effect(() => {
      const ws = this.auth.activeWorkspace()?.id ?? null;
      this.auth.role();
      const workspaceId = ws && this.auth.can('tickets.read') ? ws : null;
      untracked(() => void this.startCounts(workspaceId));
    });

    // One event stream per tab for the active workspace, and the member's notifications.
    effect(() => {
      const ws = this.auth.activeWorkspace()?.id ?? null;
      const userId = this.auth.user()?.id ?? null;
      this.auth.role();
      const feed = ws && userId && this.auth.can('tickets.read');
      untracked(() => void this.startRealtime(ws, feed ? userId : null));
    });

    // Demo workspaces get a "resets in X min" banner and the guided tour (loaded on demand).
    effect(() => {
      const ws = this.auth.activeWorkspace()?.id ?? null;
      const host = this.demoHost();
      untracked(() => void this.syncDemo(ws, host ?? null));
    });

    inject(DestroyRef).onDestroy(() => {
      this.palette.close();
      this.ticketCounts()?.stop();
      this.realtimeSeq++;
      this.notifications()?.stop();
      this.hub?.activate(null);
    });
  }

  private async syncDemo(workspaceId: string | null, host: ViewContainerRef | null): Promise<void> {
    const demo = readDemoSession();
    const show = !!host && !!demo && demo.workspaceId === workspaceId;
    const seq = ++this.demoSeq;
    if (!show) {
      this.demoRef?.destroy();
      this.demoRef = null;
      return;
    }
    if (this.demoRef) {
      this.demoRef.setInput('session', demo);
      return;
    }
    try {
      const { DemoOverlayComponent } = await import('../features/demo/demo-overlay.component');
      if (seq !== this.demoSeq || this.demoHost() !== host) return;
      this.demoRef = host.createComponent(DemoOverlayComponent);
      this.demoRef.setInput('session', demo);
    } catch {
      // Without the chunk there is no banner; the workspace itself still works.
    }
  }

  private async startCounts(workspaceId: string | null): Promise<void> {
    if (!workspaceId && !this.ticketCounts()) return;
    try {
      const { TicketCounts } = await import('../features/tickets/data/ticket-counts');
      const counts = this.injector.get(TicketCounts);
      this.ticketCounts.set(counts);
      counts.start(workspaceId);
    } catch {
      // A failed chunk load only costs the badge.
    }
  }

  private async startRealtime(workspaceId: string | null, userId: string | null): Promise<void> {
    const seq = ++this.realtimeSeq;
    if (!workspaceId) {
      // Signed out or no workspace: close the stream, clear the feed and take the bell away at
      // once (a stopped centre left in place would still show an empty bell).
      this.notifications()?.stop();
      this.notifications.set(null);
      this.hub?.activate(null);
      return;
    }
    try {
      const [{ WorkspaceEvents }, { NotificationCentre }] = await Promise.all([
        import('../core/realtime/workspace-events'),
        import('../features/notifications/notification-centre'),
      ]);
      if (seq !== this.realtimeSeq) return;
      this.hub = this.injector.get(WorkspaceEvents);
      this.hub.activate(workspaceId);
      const centre = this.injector.get(NotificationCentre);
      centre.start(userId ? workspaceId : null, userId);
      this.notifications.set(userId ? centre : null);
    } catch {
      // A failed chunk load costs live updates outside the pages and the bell; pages still work.
    }
  }

  private focusPageHeading(): void {
    const main = this.main().nativeElement;
    const heading = main.querySelector<HTMLElement>('h1');
    if (heading) {
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    } else {
      main.focus({ preventScroll: true });
    }
    void this.announcer.announce(this.doc.title.replace(/ · Resolve$/, ''), 'polite');
  }

  protected skipToContent(): void {
    this.main().nativeElement.focus();
  }

  protected retryApi(): void {
    this.apiStatus.refresh();
  }

  protected async onSwitchWorkspace(id: string): Promise<void> {
    if (id === CREATE_WORKSPACE_ID) {
      await this.router.navigateByUrl('/workspaces/new');
      return;
    }
    if (id === this.auth.activeWorkspace()?.id) return;
    try {
      await this.auth.switchWorkspace(id);
      this.toast.success(`Switched to ${this.auth.activeWorkspace()?.name ?? 'workspace'}`);
      await this.router.navigateByUrl('/inbox');
    } catch (err: unknown) {
      this.toast.error('Could not switch workspace', { description: toAppError(err).message });
    }
  }

  protected async onUserAction(action: UserMenuAction): Promise<void> {
    switch (action) {
      case 'account':
        await this.router.navigateByUrl('/settings/account');
        break;
      case 'preferences':
        await this.router.navigateByUrl('/settings/preferences');
        break;
      case 'privacy':
        await this.router.navigateByUrl('/privacy');
        break;
      case 'terms':
        await this.router.navigateByUrl('/terms');
        break;
      case 'sign-out':
        await this.auth.logout();
        break;
      case 'sign-out-everywhere': {
        const ok = await this.confirm.ask({
          title: 'Sign out everywhere?',
          message:
            'Every device signed in to your account, including this one, is signed out. You will need to sign in again.',
          confirmLabel: 'Sign out everywhere',
          tone: 'danger',
        });
        if (!ok) return;
        try {
          await this.auth.logoutEverywhere();
        } catch (err: unknown) {
          this.toast.error('Could not sign out everywhere', {
            description: toAppError(err).message,
          });
        }
        break;
      }
    }
  }

  protected async resendVerification(): Promise<void> {
    // A paused button explains itself inline; other failures get a toast.
    const failure = await this.resender.send();
    if (failure?.cooldownMs === 0) {
      this.toast.error('Could not send the link', { description: failure.message });
    }
  }

  protected onNavigated(): void {
    if (this.state.drawerOpen()) {
      this.drawerRestoreTarget = 'main';
      this.state.closeDrawer();
    }
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    const key = event.key;
    const paletteOpen = this.palette.isOpen();
    // Another modal (confirm dialog) or an open overlay (menu) owns the keyboard.
    const otherModalOpen = !paletteOpen && this.modalOpen();

    if ((event.metaKey || event.ctrlKey) && !event.altKey && key.toLowerCase() === 'k') {
      if (otherModalOpen) return;
      event.preventDefault();
      this.palette.toggle();
      return;
    }

    if (key === 'Escape' && this.state.drawerOpen() && !otherModalOpen) {
      this.state.closeDrawer();
      return;
    }

    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (paletteOpen || otherModalOpen || this.inOverlay(event.target)) return;
    if (isTypingTarget(event.target)) return;
    // WCAG 2.1.4: single-character shortcuts can be turned off in Settings > Shortcuts.
    if (!this.shortcuts.singleKeyEnabled()) return;

    const now = Date.now();
    if (this.pendingGoAt && now - this.pendingGoAt < SEQUENCE_TIMEOUT_MS) {
      this.pendingGoAt = 0;
      const target = navItemsFor(this.hasWorkspace()).find(
        (i) => i.shortcut === `G ${key.toUpperCase()}`,
      );
      if (target) {
        event.preventDefault();
        void this.router.navigateByUrl(target.path);
      }
      return;
    }

    switch (key) {
      case '/':
        event.preventDefault();
        void this.palette.open();
        break;
      case '[':
        event.preventDefault();
        this.state.toggleSidebar();
        break;
      case 'g':
      case 'G':
        this.pendingGoAt = now;
        break;
      default:
        break;
    }
  }

  private modalOpen(): boolean {
    // MatDialog opens through the CDK Dialog service, so this counts confirm dialogs too.
    return (
      this.dialogs.openDialogs.length > 0 ||
      !!this.doc.querySelector(
        '.cdk-overlay-container [role="dialog"], .cdk-overlay-container [role="alertdialog"]',
      )
    );
  }

  private inOverlay(target: EventTarget | null): boolean {
    return target instanceof Element && !!target.closest('.cdk-overlay-container');
  }
}
