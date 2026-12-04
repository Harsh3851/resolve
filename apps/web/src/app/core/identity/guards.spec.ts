import { TestBed } from '@angular/core/testing';
import {
  type ActivatedRouteSnapshot,
  Router,
  type RouterStateSnapshot,
  UrlTree,
  provideRouter,
} from '@angular/router';
import { AuthService } from './auth.service';
import { authGuard, reachableWithoutWorkspace, safeReturnUrl } from './guards';

describe('safeReturnUrl', () => {
  it('keeps in-app paths and rejects open redirects', () => {
    expect(safeReturnUrl('/settings/members')).toBe('/settings/members');
    expect(safeReturnUrl('https://evil.example')).toBe('/inbox');
    expect(safeReturnUrl('//evil.example/x')).toBe('/inbox');
    expect(safeReturnUrl('/\\evil.example')).toBe('/inbox');
    expect(safeReturnUrl(null)).toBe('/inbox');
    expect(safeReturnUrl('/auth/login')).toBe('/inbox');
  });
});

describe('reachableWithoutWorkspace', () => {
  it('lets through creating a workspace and the account page, with any query or fragment', () => {
    for (const url of [
      '/workspaces/new',
      '/settings/account',
      '/settings/account/',
      '/settings/account?from=create',
      '/settings/account#delete-account-title',
    ]) {
      expect(reachableWithoutWorkspace(url)).withContext(url).toBeTrue();
    }
  });

  it('refuses every page that works on a workspace, and look-alike paths', () => {
    for (const url of [
      '/inbox',
      '/settings',
      '/settings/preferences',
      '/settings/danger',
      '/settings/members',
      '/settings/accounting',
      '/settings/account/extra',
      '/workspaces/newer',
      '/inbox?next=/settings/account',
      '',
    ]) {
      expect(reachableWithoutWorkspace(url)).withContext(url).toBeFalse();
    }
  });
});

/*
 * Production QA finding F6: someone who deleted their only workspace was sent to /workspaces/new
 * from every URL, so they could never reach Settings > Account to delete their account.
 */
describe('authGuard', () => {
  async function run(
    url: string,
    session: { status: 'authenticated' | 'anonymous'; workspaces: number },
  ): Promise<true | string> {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: AuthService,
          useValue: {
            ensureRestored: () => Promise.resolve(),
            status: () => session.status,
            workspaces: () => Array.from({ length: session.workspaces }, (_, i) => ({ id: i })),
          },
        },
      ],
    });
    const result = await TestBed.runInInjectionContext(() =>
      authGuard({} as unknown as ActivatedRouteSnapshot, { url } as unknown as RouterStateSnapshot),
    );
    if (result === true) return true;
    expect(result instanceof UrlTree).toBeTrue();
    return TestBed.inject(Router).serializeUrl(result as UrlTree);
  }

  it('without a workspace: the account page and workspace creation open', async () => {
    const none = { status: 'authenticated', workspaces: 0 } as const;
    expect(await run('/settings/account', none)).toBeTrue();
    TestBed.resetTestingModule();
    expect(await run('/workspaces/new', none)).toBeTrue();
  });

  it('without a workspace: every other shell page goes to workspace creation', async () => {
    const none = { status: 'authenticated', workspaces: 0 } as const;
    for (const url of ['/inbox', '/settings/danger', '/settings/preferences', '/tickets/abc']) {
      expect(await run(url, none))
        .withContext(url)
        .toBe('/workspaces/new');
      TestBed.resetTestingModule();
    }
  });

  it('with a workspace nothing is redirected', async () => {
    const one = { status: 'authenticated', workspaces: 1 } as const;
    expect(await run('/inbox', one)).toBeTrue();
    TestBed.resetTestingModule();
    expect(await run('/settings/account', one)).toBeTrue();
  });

  it('signed out: the account page still needs a session and returns there after sign-in', async () => {
    expect(await run('/settings/account', { status: 'anonymous', workspaces: 0 })).toBe(
      '/auth/login?returnUrl=%2Fsettings%2Faccount',
    );
  });
});
