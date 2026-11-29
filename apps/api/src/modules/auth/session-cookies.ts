import type { Request, Response } from 'express';

/** httpOnly refresh cookie, sent only to the auth routes (ADR-0006). */
export const REFRESH_COOKIE = '__Secure-rs_rt';
/** Readable CSRF cookie: HMAC(CSRF_SECRET, family id); echoed in X-CSRF-Token. */
export const CSRF_COOKIE = '__Host-rs_csrf';
export const CSRF_HEADER = 'x-csrf-token';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

/** Parses the Cookie header (RFC 6265 pairs); the first occurrence of a name wins. */
export function readCookies(req: Request): Record<string, string | undefined> {
  const out = Object.create(null) as Record<string, string | undefined>;
  const header = req.headers.cookie;
  if (!header) return out;
  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (Object.hasOwn(out, name)) continue;
    let value = pair.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

/**
 * True when the Cookie header carries `name` more than once. A sibling subdomain can plant a
 * second `__Secure-` cookie with a narrower path; treating duplicates as an attack (clear and
 * 400) avoids a refresh/login loop on the planted value (review L3).
 */
export function hasDuplicateCookie(req: Request, name: string): boolean {
  const header = req.headers.cookie;
  if (!header) return false;
  let count = 0;
  for (const pair of header.split(';')) {
    if (pair.slice(0, pair.indexOf('=')).trim() === name) count++;
  }
  return count > 1;
}

export function setSessionCookies(
  res: Response,
  refreshToken: string,
  csrfToken: string,
  expiresAt: Date,
  now = Date.now(),
): void {
  const maxAge = Math.max(0, expiresAt.getTime() - now);
  res.cookie(REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    maxAge,
  });
  res.cookie(CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure: true,
    sameSite: 'strict',
    path: '/',
    maxAge,
  });
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
  });
  res.clearCookie(CSRF_COOKIE, { httpOnly: false, secure: true, sameSite: 'strict', path: '/' });
}
