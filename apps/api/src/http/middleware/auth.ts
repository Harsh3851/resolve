import { hasPermission, type Permission } from '@resolve/shared';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import type { ApiKeysService } from '../../modules/api-keys/service.js';
import { looksLikeApiKey } from '../../modules/api-keys/service.js';
import { AccessTokenError, type AccessTokens } from '../../modules/auth/access-tokens.js';
import type { AuthService } from '../../modules/auth/service.js';
import type { Principal, RequestMeta, TenantContext, UserContext } from '../../modules/context.js';
import type { WorkspacesService } from '../../modules/workspaces/service.js';
import { AppError } from '../errors.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

interface Locals {
  principal?: Principal;
  tenant?: TenantContext;
}

const locals = (res: Response): Locals => res.locals as Locals;

export function requestMeta(req: Request): RequestMeta {
  const ua = req.headers['user-agent'];
  return {
    ...(typeof req.id === 'string' ? { requestId: req.id } : {}),
    ip: req.ip ?? null,
    userAgent: typeof ua === 'string' ? ua.slice(0, 255) : null,
  };
}

export function principalOf(res: Response): Principal {
  const p = locals(res).principal;
  if (!p) throw new Error('route has no authenticate() guard');
  return p;
}

export function userContext(req: Request, res: Response): UserContext {
  const p = principalOf(res);
  if (p.kind !== 'user') throw AppError.forbidden('This action requires a signed-in user');
  return {
    userId: p.userId,
    sessionId: p.sessionId,
    emailVerified: p.emailVerified,
    meta: requestMeta(req),
  };
}

export function tenantContext(res: Response): TenantContext {
  const t = locals(res).tenant;
  if (!t) throw new Error('route has no resolveTenant() guard');
  return t;
}

export interface AuthGuardDeps {
  tokens: AccessTokens;
  auth: AuthService;
  apiKeys: ApiKeysService;
  workspaces: WorkspacesService;
}

const unauthenticated = () => AppError.unauthenticated('Authentication required');

function bearer(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(header.trim());
  return match?.[1];
}

/**
 * Request pipeline guards (ARCHITECTURE 4.2): authenticate -> resolveTenant -> authorize.
 * Each returns an Express middleware; `bind()` (contract-route.ts) composes them from the
 * route contract, so a route cannot be mounted with weaker guards than it documents.
 */
export function createAuthGuards(deps: AuthGuardDeps) {
  /** Verifies the bearer credential; `allowApiKey` also accepts `rs_sk_` workspace keys. */
  function authenticate(allowApiKey: boolean): RequestHandler {
    return async (req: Request, res: Response, next: NextFunction) => {
      const token = bearer(req);
      if (!token) throw unauthenticated();
      if (looksLikeApiKey(token)) {
        if (!allowApiKey) throw AppError.unauthenticated('API keys cannot be used on this route');
        const key = await deps.apiKeys.authenticate(token);
        if (!key) throw unauthenticated();
        locals(res).principal = {
          kind: 'apiKey',
          keyId: key.keyId,
          workspaceId: key.workspaceId,
          scopes: key.scopes,
        };
        next();
        return;
      }
      let claims;
      try {
        claims = await deps.tokens.verify(token);
      } catch (err) {
        if (err instanceof AccessTokenError) throw unauthenticated();
        throw err;
      }
      const status = await deps.auth.userStatus(claims.userId);
      if (status.disabled) throw unauthenticated();
      if (!(await deps.auth.sessionActive(claims.userId, claims.sessionId))) {
        throw AppError.unauthenticated('Your session has ended; sign in again', 'SESSION_REVOKED');
      }
      locals(res).principal = {
        kind: 'user',
        userId: claims.userId,
        sessionId: claims.sessionId,
        emailVerified: status.emailVerified,
      };
      req.log = req.log.child({ userId: claims.userId });
      next();
    };
  }

  /**
   * Loads the caller's membership of `:workspaceId` and enters that tenant scope for the rest
   * of the request. Non-members, unknown ids, malformed ids and soft-deleted workspaces all
   * get the same 404, so workspace existence is never confirmed.
   */
  const resolveTenant: RequestHandler = async (req, res, next) => {
    const raw = req.params['workspaceId'];
    const principal = principalOf(res);
    if (typeof raw !== 'string' || !ULID.test(raw)) throw AppError.notFound();
    const workspaceId = toWorkspaceId(raw);
    const userId = principal.kind === 'user' ? principal.userId : undefined;
    const meta = requestMeta(req);
    const role = await runInTenant({ workspaceId, ...(userId ? { userId } : {}) }, async () => {
      if (principal.kind === 'user')
        return deps.workspaces.membershipRole(workspaceId, principal.userId);
      if (principal.workspaceId !== workspaceId) return undefined;
      return (await deps.workspaces.workspaceIsLive(workspaceId)) ? null : undefined;
    });
    if (role === undefined) throw AppError.notFound();
    locals(res).tenant = { workspaceId, principal, role, meta };
    req.log = req.log.child({ workspaceId });
    runInTenant(
      {
        workspaceId,
        ...(userId ? { userId } : {}),
        ...(meta.requestId ? { requestId: meta.requestId } : {}),
      },
      () => {
        next();
      },
    );
  };

  /** Role permission for members; scope membership for API keys. */
  function authorize(permission: Permission): RequestHandler {
    return (_req, res, next) => {
      const t = tenantContext(res);
      if (t.principal.kind === 'apiKey') {
        if (!t.principal.scopes.includes(permission)) {
          throw AppError.withReason(
            403,
            'FORBIDDEN',
            'SCOPE_MISSING',
            'The API key lacks the required scope',
          );
        }
      } else if (!t.role || !hasPermission(t.role, permission)) {
        throw AppError.forbidden();
      }
      next();
    };
  }

  return { authenticate, resolveTenant, authorize };
}

export type AuthGuards = ReturnType<typeof createAuthGuards>;

/**
 * Cookie routes (/auth/refresh, /auth/logout): the Origin header is mandatory and must be on
 * the CORS allowlist (ADR-0006), in addition to SameSite=Strict and the CSRF token.
 */
export function requireAllowedOrigin(origins: readonly string[]): RequestHandler {
  const allowed = new Set(origins);
  return (req, _res, next) => {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !allowed.has(origin)) {
      throw AppError.withReason(403, 'FORBIDDEN', 'ORIGIN_NOT_ALLOWED', 'Origin not allowed');
    }
    next();
  };
}
