import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { type ComponentFixture, DeferBlockBehavior, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { Router, provideRouter } from '@angular/router';
import { ApiStatusService } from '../core/api-status/api-status.service';
import { SessionTokens } from '../core/auth/session-tokens';
import { AuthService } from '../core/identity/auth.service';
import { WorkspaceEvents } from '../core/realtime/workspace-events';
import { NotificationCentre } from '../features/notifications/notification-centre';
import { TicketCounts } from '../features/tickets/data/ticket-counts';
import { TEST_USER_ID, TEST_WORKSPACE_ID } from '../testing/fake-auth';
import { CommandPaletteService } from './command-palette/command-palette.service';
import { ShellComponent } from './shell.component';
import { TopbarComponent } from './topbar/topbar.component';

@Component({ template: '', changeDetection: ChangeDetectionStrategy.OnPush })
class BlankPageComponent {}

interface TestWorkspace {
  id: string;
  name: string;
  slug: string;
  role: 'owner';
}

const WORKSPACE: TestWorkspace = {
  id: TEST_WORKSPACE_ID,
  name: 'Northwind Support',
  slug: 'northwind',
  role: 'owner',
};

/*
 * The shell with and without a workspace. Someone who left or deleted their last workspace gets a
 * minimal shell: their account, "Create a workspace", the legal pages and signing out. Nothing
 * else is linked (every other page needs a workspace and would bounce), there is no bell, and the
 * event stream, the notification feed and the ticket counts are never started.
 */
describe('ShellComponent', () => {
  let fixture: ComponentFixture<ShellComponent>;
  let workspaces: ReturnType<typeof signal<TestWorkspace[]>>;
  let hub: { activate: jasmine.Spy };
  let centre: {
    start: jasmine.Spy;
    stop: jasmine.Spy;
    unread: () => number;
    arrival: () => number;
  };
  let counts: { start: jasmine.Spy; stop: jasmine.Spy; counts: () => null };

  function render(initial: TestWorkspace[]): void {
    workspaces = signal(initial);
    const activeWorkspace = computed(() => workspaces()[0] ?? null);
    hub = { activate: jasmine.createSpy('activate') };
    centre = {
      start: jasmine.createSpy('start'),
      stop: jasmine.createSpy('stop'),
      unread: () => 0,
      arrival: () => 0,
    };
    counts = {
      start: jasmine.createSpy('start'),
      stop: jasmine.createSpy('stop'),
      counts: () => null,
    };
    TestBed.configureTestingModule({
      // The bell is a deferred chunk: left unloaded here, the topbar's input is what is checked.
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideNoopAnimations(),
        // No request is expected: the verification resender only builds its API client.
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([{ path: '**', component: BlankPageComponent }]),
        {
          provide: AuthService,
          useValue: {
            workspaces,
            activeWorkspace,
            role: computed(() => activeWorkspace()?.role ?? null),
            user: signal({
              id: TEST_USER_ID,
              email: 'owner@example.com',
              displayName: 'Avery Owner',
              emailVerified: true,
            }),
            emailVerified: () => true,
            can: () => activeWorkspace() !== null,
            logout: () => Promise.resolve(),
          },
        },
        {
          provide: ApiStatusService,
          useValue: { status: signal({ state: 'checking' }), refresh: () => undefined },
        },
        {
          provide: SessionTokens,
          useValue: { connection: signal('ok'), retryNow: () => undefined },
        },
        { provide: WorkspaceEvents, useValue: hub },
        { provide: NotificationCentre, useValue: centre },
        { provide: TicketCounts, useValue: counts },
      ],
    });
    fixture = TestBed.createComponent(ShellComponent);
    fixture.detectChanges();
  }

  /** The shell loads its realtime layer with dynamic imports: wait for their effects. */
  async function until(check: () => boolean, what: string): Promise<void> {
    const started = Date.now();
    while (!check()) {
      if (Date.now() - started > 5_000) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
      fixture.detectChanges();
    }
  }

  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const sidebarLinks = (): { text: string; href: string | null }[] =>
    Array.from(el().querySelectorAll<HTMLAnchorElement>('#rs-sidebar a')).map((a) => ({
      text: (a.querySelector('.link-label, .wordmark')?.textContent ?? '').trim(),
      href: a.getAttribute('href'),
    }));
  const bellCentre = (): unknown =>
    (
      fixture.debugElement.query(By.directive(TopbarComponent)).componentInstance as TopbarComponent
    ).notifications();
  const userMenuItems = (): string[] => {
    el().querySelector<HTMLElement>('[data-testid="user-menu"]')?.click();
    fixture.detectChanges();
    const labels = Array.from(document.querySelectorAll('.rs-menu-panel [role="menuitem"]')).map(
      (i) => (i.textContent ?? '').trim(),
    );
    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')?.click();
    fixture.detectChanges();
    return labels;
  };
  const MINIMAL_LINKS = [
    { text: 'Resolve', href: '/settings/account' },
    { text: 'Account', href: '/settings/account' },
    { text: 'Create a workspace', href: '/workspaces/new' },
  ];

  it('without a workspace links only to the account, workspace creation, legal pages and sign-out', async () => {
    render([]);
    expect(sidebarLinks()).toEqual(MINIMAL_LINKS);
    expect(el().querySelector('rs-workspace-switcher')).toBeNull();
    expect(el().querySelector('#rs-sidebar .group-label')?.textContent?.trim()).toBe(
      'No workspace',
    );
    expect(userMenuItems()).toEqual([
      'Account and security',
      'Privacy notice',
      'Terms of service',
      'Sign out',
      'Sign out everywhere',
    ]);

    // No bell, and nothing that would open a stream or poll: the realtime layer is not started
    // (give the shell's effects and any dynamic import time to have run).
    await new Promise((r) => setTimeout(r, 100));
    fixture.detectChanges();
    expect(bellCentre()).toBeNull();
    expect(el().querySelector('rs-notification-bell')).toBeNull();
    expect(hub.activate).not.toHaveBeenCalled();
    expect(centre.start).not.toHaveBeenCalled();
    expect(counts.start).not.toHaveBeenCalled();
  });

  it('without a workspace the palette and the "go to" keys offer no workspace page', () => {
    render([]);
    const ids = TestBed.inject(CommandPaletteService)
      .commands()
      .map((c) => c.id);
    expect(ids.filter((id) => id.startsWith('go-'))).toEqual([]);
    expect(ids).not.toContain('members');
    expect(ids).toEqual(jasmine.arrayContaining(['new-workspace', 'account', 'sign-out']));

    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    for (const key of ['g', 'i']) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }
    expect(navigate).not.toHaveBeenCalled();
  });

  it('with a workspace shows the full navigation and starts the stream and the feed', async () => {
    render([WORKSPACE]);
    expect(sidebarLinks().map((l) => l.href)).toEqual(
      jasmine.arrayContaining(['/inbox', '/knowledge', '/analytics', '/settings']),
    );
    expect(sidebarLinks()[0]).toEqual({ text: 'Resolve', href: '/inbox' });
    expect(el().querySelector('rs-workspace-switcher')).not.toBeNull();
    expect(userMenuItems()).toContain('Preferences');
    const ids = TestBed.inject(CommandPaletteService)
      .commands()
      .map((c) => c.id);
    expect(ids).toEqual(jasmine.arrayContaining(['go-inbox', 'members']));

    await until(() => centre.start.calls.count() > 0, 'the notification centre');
    expect(hub.activate).toHaveBeenCalledWith(TEST_WORKSPACE_ID);
    expect(centre.start).toHaveBeenCalledWith(TEST_WORKSPACE_ID, TEST_USER_ID);
    await until(() => counts.start.calls.count() > 0, 'the ticket counts');
    expect(counts.start).toHaveBeenCalledWith(TEST_WORKSPACE_ID);
    await until(() => bellCentre() !== null, 'the bell');
    expect(bellCentre()).toBe(centre);
  });

  it('losing the last workspace closes the stream, stops the feed and takes the bell away', async () => {
    render([WORKSPACE]);
    await until(() => bellCentre() !== null, 'the bell');
    await until(() => counts.start.calls.count() > 0, 'the ticket counts');
    hub.activate.calls.reset();
    centre.start.calls.reset();

    workspaces.set([]);
    fixture.detectChanges();
    await until(() => centre.stop.calls.count() > 0, 'the feed to stop');
    await until(() => counts.start.calls.mostRecent().args[0] === null, 'the counts to stop');
    fixture.detectChanges();

    expect(hub.activate.calls.allArgs()).toEqual([[null]]);
    expect(centre.start).not.toHaveBeenCalled();
    expect(bellCentre()).toBeNull();
    expect(sidebarLinks()).toEqual(MINIMAL_LINKS);
    expect(el().querySelector('rs-workspace-switcher')).toBeNull();
  });
});
