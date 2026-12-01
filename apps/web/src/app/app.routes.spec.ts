import { UrlSegment } from '@angular/router';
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
