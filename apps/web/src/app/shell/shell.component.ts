import { A11yModule, LiveAnnouncer } from '@angular/cdk/a11y';
import { Dialog } from '@angular/cdk/dialog';
import { DOCUMENT } from '@angular/common';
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
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { type ActivatedRouteSnapshot, NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { ApiStatusService } from '../core/api-status/api-status.service';
import { NetworkStatusService } from '../core/network/network-status.service';
import { ShortcutPreferencesService } from '../core/shortcuts/shortcut-preferences.service';
import { ButtonDirective } from '../ui/button/button.directive';
import { CalloutComponent } from '../ui/callout/callout.component';
import { CommandPaletteService } from './command-palette/command-palette.service';
import { GROUP_LABELS, NAV_ITEMS, type NavCounts } from './navigation';
import { ShellStateService } from './shell-state.service';
import { SidebarComponent } from './sidebar/sidebar.component';
import { type SessionUser } from './sidebar/user-menu.component';
import { TopbarComponent } from './topbar/topbar.component';
import { type WorkspaceSummary } from './workspace-switcher/workspace-switcher.component';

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
  private readonly dialogs = inject(Dialog);
  private readonly shortcuts = inject(ShortcutPreferencesService);
  private readonly main = viewChild.required<ElementRef<HTMLElement>>('main');

  /** Session-fed slots. Phase 2 (auth + tenancy) provides real values; signed out is honest. */
  protected readonly workspace = signal<WorkspaceSummary | null>(null);
  protected readonly workspaces = signal<readonly WorkspaceSummary[]>([]);
  protected readonly user = signal<SessionUser | null>(null);
  /** Nav badge counts, fed by the realtime layer in Phase 3. */
  protected readonly counts = signal<NavCounts>({});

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
    const path = this.url().split(/[?#]/)[0] ?? '';
    const area = path.startsWith('/tickets/') ? '/inbox' : path;
    const item = NAV_ITEMS.find((i) => area === i.path || area.startsWith(`${i.path}/`));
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

    inject(DestroyRef).onDestroy(() => {
      this.palette.close();
    });
  }

  protected skipToContent(): void {
    this.main().nativeElement.focus();
  }

  protected retryApi(): void {
    this.apiStatus.refresh();
  }

  protected onSwitchWorkspace(id: string): void {
    const ws = this.workspaces().find((w) => w.id === id);
    if (ws) this.workspace.set(ws);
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
      const target = NAV_ITEMS.find((i) => i.shortcut === `G ${key.toUpperCase()}`);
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
