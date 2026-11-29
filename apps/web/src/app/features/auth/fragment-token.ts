import { Location } from '@angular/common';
import { inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

/**
 * Reads the single-use `#token=` from an email link and removes it from the address bar right
 * away, so it does not stay in history or get copied along with the URL. Fragments never
 * reach servers or Referer headers (ADR-0006). Call in an injection context.
 */
export function takeFragmentToken(): string | null {
  const route = inject(ActivatedRoute);
  const location = inject(Location);
  const fragment = route.snapshot.fragment ?? '';
  const token = new URLSearchParams(fragment).get('token');
  if (fragment) location.replaceState(location.path(false).split('#')[0] ?? '/');
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}
