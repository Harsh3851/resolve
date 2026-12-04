import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, RouterOutlet, UrlSegment, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AuthService } from './core/identity/auth.service';
import { DEV_ROUTES } from './dev-routes';
import { SHELL_PREFIXES, routes, unknownPublicPath } from './app.routes';

const seg = (...paths: string[]) => paths.map((p) => new UrlSegment(p, {}));

describe('route table', () => {
  it('lists every shell page in SHELL_PREFIXES (signed-out visitors are sent to sign in)', () => {
    const shell = routes.find((r) => r.path === '' && r.canActivate && r.children);
    const firsts = (shell?.children ?? [])
      .map((c) => c.path?.split('/')[0])
      .filter((p): p is string => !!p && p !== '**');
    for (const p of [...firsts, ...DEV_ROUTES.map((r) => r.path ?? '')]) {
      expect(SHELL_PREFIXES.has(p)).withContext(p).toBeTrue();
    }
  });

  it('serves the legal pages outside the auth guard', () => {
    for (const path of ['privacy', 'terms']) {
      const route = routes.find((r) => r.path === path);
      expect(route).withContext(path).toBeDefined();
      expect(route?.canActivate).toBeUndefined();
    }
  });

  it('matches unknown paths for the public 404 but never app pages', () => {
    expect(unknownPublicPath(seg('no-such-page', 'deep'))?.consumed.length).toBe(2);
    expect(unknownPublicPath(seg('tickets', '01J'))).toBeNull();
    expect(unknownPublicPath(seg('settings'))).toBeNull();
    expect(unknownPublicPath([])).toBeNull();
  });
});

/*
 * Review L5: the auth guard ran only when the shell was entered. From the account page, someone
 * with no workspace could follow the sidebar to Inbox or Knowledge, which then never load. The
 * shell route's own guards (taken from the real route table) are run here over stand-in pages.
 */
describe('shell guards between sibling pages', () => {
  @Component({
    imports: [RouterOutlet],
    template: '<router-outlet />',
    changeDetection: ChangeDetectionStrategy.OnPush,
  })
  class StubShellComponent {}
  @Component({ template: 'page', changeDetection: ChangeDetectionStrategy.OnPush })
  class StubPageComponent {}

  async function setup(workspaceCount: number) {
    const shell = routes.find((r) => r.path === '' && r.canActivate && r.children);
    const workspaces = signal(Array.from({ length: workspaceCount }, (_, i) => ({ id: i })));
    const status = signal<'authenticated' | 'anonymous'>('authenticated');
    let restores = 0;
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'auth/login', component: StubPageComponent },
          {
            path: '',
            ...(shell?.canActivate ? { canActivate: shell.canActivate } : {}),
            ...(shell?.canActivateChild ? { canActivateChild: shell.canActivateChild } : {}),
            component: StubShellComponent,
            children: ['inbox', 'knowledge', 'workspaces/new', 'settings/account'].map((path) => ({
              path,
              component: StubPageComponent,
            })),
          },
        ]),
        {
          provide: AuthService,
          useValue: {
            ensureRestored: () => {
              restores += 1;
              return Promise.resolve();
            },
            status,
            workspaces,
          },
        },
      ],
    });
    const harness = await RouterTestingHarness.create();
    const router = TestBed.inject(Router);
    const go = async (url: string): Promise<string> => {
      await harness.navigateByUrl(url);
      return router.url;
    };
    return { go, workspaces, status, restores: () => restores };
  }

  it('without a workspace, leaving the account page for Inbox leads to workspace creation', async () => {
    const t = await setup(1);
    expect(await t.go('/inbox')).toBe('/inbox');
    t.workspaces.set([]); // the only workspace was deleted
    expect(await t.go('/settings/account')).toBe('/settings/account');
    expect(await t.go('/inbox')).toBe('/workspaces/new');
    expect(await t.go('/settings/account')).toBe('/settings/account');
    expect(await t.go('/knowledge')).toBe('/workspaces/new');
    // No loop: the page it leads to opens.
    expect(await t.go('/workspaces/new')).toBe('/workspaces/new');
  });

  it('with a workspace nothing changes, and the check makes no request', async () => {
    const t = await setup(1);
    expect(await t.go('/inbox')).toBe('/inbox');
    const before = t.restores();
    expect(await t.go('/knowledge')).toBe('/knowledge');
    expect(await t.go('/settings/account')).toBe('/settings/account');
    // One check per navigation between sibling pages: session state already in memory.
    expect(t.restores() - before).toBe(2);
  });

  it('a session that ended is noticed on the next page change', async () => {
    const t = await setup(1);
    expect(await t.go('/inbox')).toBe('/inbox');
    t.status.set('anonymous');
    expect(await t.go('/knowledge')).toBe('/auth/login?returnUrl=%2Fknowledge');
  });
});
