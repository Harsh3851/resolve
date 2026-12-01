import { TestBed } from '@angular/core/testing';
import {
  type ActivatedRouteSnapshot,
  Router,
  type Route,
  UrlTree,
  provideRouter,
} from '@angular/router';
import { type Permission, ROLES, ROLE_PERMISSIONS } from '@resolve/shared';
import { routes } from '../../app.routes';
import { AuthService } from './auth.service';
import { permissionGuard } from './guards';

/** Every settings route that declares `data.permission`, read from the real route table. */
function permissionRoutes(): { path: string; permission: Permission }[] {
  const shell = routes.find((r) => r.children?.some((c) => c.path === 'settings'));
  const settings = shell?.children?.find((c: Route) => c.path === 'settings');
  return (settings?.children ?? [])
    .filter((c) => c.data?.['permission'])
    .map((c) => ({ path: c.path ?? '', permission: c.data?.['permission'] as Permission }));
}

describe('permissionGuard over ROLE_PERMISSIONS (table-driven)', () => {
  const table = permissionRoutes();

  it('covers the protected settings routes', () => {
    expect(table.map((r) => r.path).sort()).toEqual(
      [
        'ai',
        'ai-calls',
        'api-keys',
        'audit',
        'channels',
        'invites',
        'members',
        'quarantine',
        'sla',
        'webhooks',
        'widget',
        'workspace',
      ].sort(),
    );
  });

  for (const role of ROLES) {
    for (const { path, permission } of table) {
      const allowed = ROLE_PERMISSIONS[role].has(permission);
      it(`${role} ${allowed ? 'may open' : 'is sent to no-access from'} /settings/${path}`, async () => {
        TestBed.configureTestingModule({
          providers: [
            provideRouter([]),
            {
              provide: AuthService,
              useValue: {
                ensureRestored: () => Promise.resolve(),
                can: (p: Permission) => ROLE_PERMISSIONS[role].has(p),
              },
            },
          ],
        });
        const snapshot = { data: { permission } } as unknown as ActivatedRouteSnapshot;
        const result = await TestBed.runInInjectionContext(() => permissionGuard(snapshot));
        if (allowed) {
          expect(result).toBeTrue();
        } else {
          expect(result instanceof UrlTree).toBeTrue();
          const url = TestBed.inject(Router).serializeUrl(result as UrlTree);
          expect(url).toBe(`/settings/no-access?need=${encodeURIComponent(permission)}`);
        }
      });
    }
  }
});
