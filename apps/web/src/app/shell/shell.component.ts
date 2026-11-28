import { A11yModule } from '@angular/cdk/a11y';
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
import { ButtonDirective } from '../ui/button/button.directive';
import { CalloutComponent } from '../ui/callout/callout.component';
import { CommandPaletteService } from './command-palette/command-palette.service';
import { NAV_ITEMS, type NavCounts } from './navigation';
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
  protected readonly state = inject(ShellStateService);
  protected readonly palette = inject(CommandPaletteService);
  protected readonly apiStatus = inject(ApiStatusService);
  protected readonly network = inject(NetworkStatusService);
  private readonly router = inject(Router);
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

    if ((event.metaKey || event.ctrlKey) && !event.altKey && key.toLowerCase() === 'k') {
      event.preventDefault();
      this.palette.toggle();
      return;
    }

    if (key === 'Escape' && this.state.drawerOpen()) {
      this.state.closeDrawer();
      return;
    }

    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (this.palette.isOpen() || isTypingTarget(event.target)) return;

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
}
