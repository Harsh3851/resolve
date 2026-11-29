import {
  type HttpErrorResponse,
  type HttpInterceptorFn,
  type HttpRequest,
} from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, from, switchMap, throwError } from 'rxjs';
import { CSRF_HEADER, SessionTokens } from './session-tokens';

const API = '/api/v1/';
/** Cookie-authenticated routes: CSRF header, never a bearer token, never retried. */
const COOKIE_ROUTES = ['/api/v1/auth/refresh', '/api/v1/auth/logout'];
/** Public routes: no bearer token, and a 401 here is an answer (wrong password), not expiry. */
const PUBLIC_ROUTES = [
  '/api/v1/auth/signup',
  '/api/v1/auth/login',
  '/api/v1/auth/email/verify',
  '/api/v1/auth/password/forgot',
  '/api/v1/auth/password/reset',
  '/api/v1/invites/preview',
  '/api/v1/invites/accept-new',
];

const pathOf = (url: string): string => url.split('?')[0] ?? url;

function withBearer(req: HttpRequest<unknown>, token: string | null): HttpRequest<unknown> {
  return token ? req.clone({ setHeaders: { Authorization: `Bearer ${token}` } }) : req;
}

/**
 * Bearer auth with silent refresh (ADR-0006): waits for a running refresh, sends the current
 * access token, and on a 401 refreshes once (single-flight, shared by concurrent requests)
 * and retries the request with the new token. If the refresh fails the session is lost and
 * the original error propagates.
 */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const path = pathOf(req.url);
  if (!path.startsWith(API)) return next(req);
  const tokens = inject(SessionTokens);

  if (COOKIE_ROUTES.includes(path)) {
    const csrf = tokens.csrfToken();
    return next(csrf ? req.clone({ setHeaders: { [CSRF_HEADER]: csrf } }) : req);
  }
  if (PUBLIC_ROUTES.includes(path)) return next(req);

  let sent: string | null = null;
  return from(tokens.settled()).pipe(
    switchMap(() => {
      sent = tokens.token;
      return next(withBearer(req, sent));
    }),
    catchError((err: HttpErrorResponse) => {
      if (err.status !== 401) return throwError(() => err);
      // Another request already refreshed while this one was in flight: just retry.
      const current = tokens.token;
      if (current && current !== sent) return next(withBearer(req, current));
      return from(tokens.refresh()).pipe(
        switchMap((fresh) => (fresh ? next(withBearer(req, fresh)) : throwError(() => err))),
      );
    }),
  );
};
