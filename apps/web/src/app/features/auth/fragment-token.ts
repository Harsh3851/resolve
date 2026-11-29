import { Location } from '@angular/common';
import { inject } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';

/**
 * Reads the single-use `#token=` from an email link and removes it everywhere it lives: the
 * address bar and history entry right away (Location), and the router's own URL tree on the
 * next tick (a replaceUrl navigation without the fragment), so the token can never travel into
 * `router.url`, a `returnUrl` or a history entry. Fragments never reach servers or Referer
 * headers (ADR-0006). Call in an injection context.
 */
export function takeFragmentToken(): string | null {
  const route = inject(ActivatedRoute);
  const router = inject(Router);
  const location = inject(Location);
  const fragment = route.snapshot.fragment ?? '';
  const token = new URLSearchParams(fragment).get('token');
  if (fragment) {
    location.replaceState(location.path(false).split('#')[0] ?? '/');
    setTimeout(() => {
      void router.navigate([], {
        relativeTo: route,
        queryParamsHandling: 'preserve',
        replaceUrl: true,
      });
    });
  }
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}
