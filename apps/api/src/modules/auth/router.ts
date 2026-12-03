import { CONTRACTS, type AcceptedResponse } from '@resolve/shared';
import type { Request, Response } from 'express';
import type { Bind } from '../../http/contract-route.js';
import { AppError } from '../../http/errors.js';
import type { AuthLimiters } from '../../http/middleware/auth-limits.js';
import { requestMeta, userContext } from '../../http/middleware/auth.js';
import type { AuthService, IssuedSession, RefreshInput } from './service.js';
import {
  clearSessionCookies,
  CSRF_COOKIE,
  CSRF_HEADER,
  hasDuplicateCookie,
  readCookies,
  REFRESH_COOKIE,
  setSessionCookies,
} from './session-cookies.js';

const accepted: AcceptedResponse = { status: 'accepted' };

function noStore(res: Response): Response {
  return res.set('Cache-Control', 'no-store');
}

export function sendSession(res: Response, session: IssuedSession, status = 200): void {
  setSessionCookies(res, session.refreshToken, session.csrfToken, session.expiresAt);
  noStore(res).status(status).json(session.response);
}

function refreshInput(req: Request, res: Response): RefreshInput {
  if (hasDuplicateCookie(req, REFRESH_COOKIE) || hasDuplicateCookie(req, CSRF_COOKIE)) {
    clearSessionCookies(res);
    throw new AppError(400, 'BAD_REQUEST', 'Conflicting session cookies; sign in again');
  }
  const cookies = readCookies(req);
  const header = req.headers[CSRF_HEADER];
  return {
    refreshToken: cookies[REFRESH_COOKIE],
    csrfCookie: cookies[CSRF_COOKIE],
    csrfHeader: typeof header === 'string' ? header : undefined,
  };
}

export function registerAuthRoutes(bind: Bind, auth: AuthService, limits: AuthLimiters): void {
  bind(CONTRACTS.signup, limits.signup, async ({ body }, req, res) => {
    await auth.signup(body, requestMeta(req));
    res.status(202).json(accepted);
  });

  bind(CONTRACTS.login, limits.login, async ({ body }, req, res) => {
    const meta = requestMeta(req);
    try {
      sendSession(res, await auth.login(body, meta));
    } catch (err) {
      // Only overload raised BEFORE the password check is exempt from lockout counting (FC-L1).
      if (meta.credentialChecked)
        (res.locals as { credentialChecked?: boolean }).credentialChecked = true;
      throw err;
    }
  });

  bind(CONTRACTS.refresh, limits.refresh, async (_input, req, res) => {
    try {
      sendSession(res, await auth.refresh(refreshInput(req, res), requestMeta(req)));
    } catch (err) {
      // A dead session must not leave stale cookies behind (CSRF failures keep them).
      if (err instanceof AppError && err.status === 401) clearSessionCookies(res);
      throw err;
    }
  });

  bind(CONTRACTS.logout, limits.refresh, async (_input, req, res) => {
    await auth.logout(refreshInput(req, res), requestMeta(req));
    clearSessionCookies(res);
    res.status(204).end();
  });

  bind(CONTRACTS.logoutAll, [], async (_input, req, res) => {
    await auth.logoutAll(userContext(req, res));
    clearSessionCookies(res);
    res.status(204).end();
  });

  bind(CONTRACTS.me, [], async (_input, req, res) => {
    noStore(res).json(await auth.me(userContext(req, res)));
  });

  bind(CONTRACTS.updateMe, limits.profile, async ({ body }, req, res) => {
    noStore(res).json({ user: await auth.updateProfile(userContext(req, res), body) });
  });

  bind(CONTRACTS.verifyEmail, limits.token, async ({ body }, req, res) => {
    await auth.verifyEmail(body.token, requestMeta(req));
    res.status(204).end();
  });

  bind(CONTRACTS.resendVerification, limits.sensitive, async (_input, req, res) => {
    await auth.resendVerification(userContext(req, res));
    res.status(202).json(accepted);
  });

  bind(CONTRACTS.forgotPassword, limits.forgot, ({ body }, req, res) => {
    auth.forgotPassword(body.email, requestMeta(req));
    res.status(202).json(accepted);
    return Promise.resolve();
  });

  bind(CONTRACTS.resetPassword, limits.token, async ({ body }, req, res) => {
    await auth.resetPassword(body.token, body.password, requestMeta(req));
    res.status(204).end();
  });

  bind(CONTRACTS.changePassword, limits.sensitive, async ({ body }, req, res) => {
    await auth.changePassword(userContext(req, res), body);
    res.status(204).end();
  });

  bind(CONTRACTS.deleteAccount, limits.sensitive, async ({ body }, req, res) => {
    await auth.deleteAccount(userContext(req, res), body);
    clearSessionCookies(res);
    res.status(204).end();
  });

  bind(CONTRACTS.listSessions, [], async (_input, req, res) => {
    noStore(res).json(await auth.listSessions(userContext(req, res)));
  });

  bind(CONTRACTS.revokeSession, [], async ({ params }, req, res) => {
    await auth.revokeSession(userContext(req, res), params.sessionId);
    res.status(204).end();
  });
}
