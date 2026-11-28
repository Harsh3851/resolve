import { BreakpointObserver } from '@angular/cdk/layout';
import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { map } from 'rxjs';
import { PreferenceStore } from '../core/storage/preference-store';

export const SIDEBAR_STORAGE_KEY = 'rs.sidebar';
/** Below this width the sidebar becomes an off-canvas drawer. */
export const MOBILE_QUERY = '(max-width: 767.98px)';
/** Without a saved preference, the sidebar starts collapsed below this width. */
const NARROW_QUERY = '(max-width: 1199.98px)';

/** Layout state of the app shell: docked sidebar collapse (persisted) and mobile drawer. */
@Injectable({ providedIn: 'root' })
export class ShellStateService {
  private readonly store = inject(PreferenceStore);
  private readonly breakpoints = inject(BreakpointObserver);

  readonly isMobile = toSignal(this.breakpoints.observe(MOBILE_QUERY).pipe(map((s) => s.matches)), {
    initialValue: this.breakpoints.isMatched(MOBILE_QUERY),
  });

  private readonly _collapsed = signal(this.initialCollapsed());
  private readonly _drawerOpen = signal(false);

  /** Docked sidebar shows icons only. Never true on mobile (the drawer is always full). */
  readonly collapsed = computed(() => !this.isMobile() && this._collapsed());
  readonly drawerOpen = computed(() => this.isMobile() && this._drawerOpen());

  constructor() {
    // Leaving the mobile layout closes the drawer so it does not reappear later.
    effect(() => {
      if (!this.isMobile()) this._drawerOpen.set(false);
    });
  }

  toggleSidebar(): void {
    if (this.isMobile()) {
      this._drawerOpen.update((v) => !v);
      return;
    }
    this.setCollapsed(!this._collapsed());
  }

  setCollapsed(collapsed: boolean): void {
    this._collapsed.set(collapsed);
    this.store.set(SIDEBAR_STORAGE_KEY, collapsed ? 'collapsed' : 'expanded');
  }

  openDrawer(): void {
    this._drawerOpen.set(true);
  }

  closeDrawer(): void {
    this._drawerOpen.set(false);
  }

  private initialCollapsed(): boolean {
    const saved = this.store.get(SIDEBAR_STORAGE_KEY);
    if (saved === 'collapsed') return true;
    if (saved === 'expanded') return false;
    return this.breakpoints.isMatched(NARROW_QUERY);
  }
}
