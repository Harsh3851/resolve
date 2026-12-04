import { inject } from '@angular/core';
import {
  type ActivatedRouteSnapshot,
  Router,
  type RouterStateSnapshot,
  type UrlTree,
} from '@angular/router';
import { type Permission } from '@resolve/shared';
import { AuthService } from './auth.service';

type GuardResult = Promise<boolean | UrlTree>;

/**
 * Shell pages that need no workspace: creating one, and the account page (change password, sign
 * out, delete the account). Someone who deleted their only workspace must still be able to delete
 * their account. Everything else in the shell works on a workspace.
 */
const WORKSPACE_FREE_PATHS: readonly string[] = ['/workspaces/new', '/settings/account'];

/** True when the URL (query and fragment ignored) is a page that works without a workspace. */
export function reachableWithoutWorkspace(url: string): boolean {
  const path = (url.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '');
  return WORKSPACE_FREE_PATHS.includes(path);
}

/** Shell routes: restore the session first; signed-out visitors go to sign-in and come back. */
export async function authGuard(
  _route: ActivatedRouteSnapshot,
  state: RouterStateSnapshot,
): GuardResult {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureRestored();
  if (auth.status() !== 'authenticated') {
    return router.createUrlTree(['/auth/login'], { queryParams: { returnUrl: state.url } });
  }
  // Someone who left or deleted every workspace has nowhere to work: create one first. Their
  // account page stays open (reachableWithoutWorkspace).
  if (auth.workspaces().length === 0 && !reachableWithoutWorkspace(state.url)) {
    return router.createUrlTree(['/workspaces/new']);
  }
  return true;
}

/** `/` shows the landing page only to signed-out visitors (canMatch: others fall through). */
export async function signedOutMatch(): Promise<boolean> {
  const auth = inject(AuthService);
  await auth.ensureRestored();
  return auth.status() !== 'authenticated';
}

/** Sign-in and sign-up: a signed-in visitor goes straight to the app. */
export async function guestGuard(route: ActivatedRouteSnapshot): GuardResult {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureRestored();
  if (auth.status() !== 'authenticated') return true;
  const returnUrl = route.queryParamMap.get('returnUrl');
  return router.parseUrl(safeReturnUrl(returnUrl));
}

/** `data.permission` on a route: the active workspace role must grant it (RBAC matrix). */
export async function permissionGuard(route: ActivatedRouteSnapshot): GuardResult {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureRestored();
  const permission = route.data['permission'] as Permission | undefined;
  if (!permission || auth.can(permission)) return true;
  return router.createUrlTree(['/settings/no-access'], { queryParams: { need: permission } });
}

/** Routes whose actions the API refuses until the email is confirmed (invites). */
export async function verifiedEmailGuard(): GuardResult {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureRestored();
  if (auth.emailVerified()) return true;
  return router.createUrlTree(['/settings/no-access'], { queryParams: { need: 'verified-email' } });
}

/** Only same-app paths: an open redirect via `?returnUrl=https://evil` is impossible. */
export function safeReturnUrl(value: string | null): string {
  if (!value?.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/inbox';
  if (value.startsWith('/auth')) return '/inbox';
  return value;
}

export const GUARDS = {
  auth: authGuard,
  guest: guestGuard,
  permission: permissionGuard,
  verified: verifiedEmailGuard,
} as const;
export type GuardName = keyof typeof GUARDS;
