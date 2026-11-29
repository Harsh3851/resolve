import { Injector, inject, runInInjectionContext } from '@angular/core';
import { type CanActivateFn } from '@angular/router';
import { type GuardName } from '../identity/guards';

/**
 * Route guards live with AuthService in a lazy chunk (they need zod-parsed API calls). This
 * wrapper keeps the route table in the initial bundle small: it loads the guard module on
 * first use and runs the guard in the original injection context.
 */
export function lazyGuard(name: GuardName): CanActivateFn {
  return (route, state) => {
    const injector = inject(Injector);
    return import('../identity/guards').then((m) =>
      runInInjectionContext(injector, () => m.GUARDS[name](route, state)),
    );
  };
}
