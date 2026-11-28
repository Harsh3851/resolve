import { BreakpointObserver, type BreakpointState } from '@angular/cdk/layout';
import { TestBed } from '@angular/core/testing';
import { BehaviorSubject } from 'rxjs';
import { PreferenceStore } from '../core/storage/preference-store';
import { SIDEBAR_STORAGE_KEY, ShellStateService } from './shell-state.service';

describe('ShellStateService', () => {
  let mobile$: BehaviorSubject<BreakpointState>;
  let stored: Map<string, string>;

  function create(isMobile: boolean): ShellStateService {
    mobile$ = new BehaviorSubject<BreakpointState>({ matches: isMobile, breakpoints: {} });
    TestBed.configureTestingModule({
      providers: [
        {
          provide: BreakpointObserver,
          useValue: { observe: () => mobile$, isMatched: () => isMobile },
        },
        {
          provide: PreferenceStore,
          useValue: {
            get: (k: string) => stored.get(k) ?? null,
            set: (k: string, v: string) => stored.set(k, v),
          },
        },
      ],
    });
    return TestBed.inject(ShellStateService);
  }

  beforeEach(() => {
    stored = new Map();
  });

  it('collapses the docked sidebar and persists the choice', () => {
    const shell = create(false);
    expect(shell.collapsed()).toBeFalse(); // wide viewport, no saved preference
    shell.toggleSidebar();
    expect(shell.collapsed()).toBeTrue();
    expect(stored.get(SIDEBAR_STORAGE_KEY)).toBe('collapsed');
  });

  it('restores a saved preference', () => {
    stored.set(SIDEBAR_STORAGE_KEY, 'collapsed');
    expect(create(false).collapsed()).toBeTrue();
  });

  it('toggles the drawer on mobile, never the collapse state', () => {
    stored.set(SIDEBAR_STORAGE_KEY, 'collapsed');
    const shell = create(true);
    expect(shell.collapsed()).toBeFalse();
    shell.toggleSidebar();
    expect(shell.drawerOpen()).toBeTrue();
    expect(stored.get(SIDEBAR_STORAGE_KEY)).toBe('collapsed');

    mobile$.next({ matches: false, breakpoints: {} });
    TestBed.flushEffects();
    expect(shell.drawerOpen()).toBeFalse();
    expect(shell.collapsed()).toBeTrue();
  });
});
