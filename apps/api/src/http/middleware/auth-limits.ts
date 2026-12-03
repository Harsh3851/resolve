import type { Request, RequestHandler } from 'express';
import type { Principal } from '../../modules/context.js';
import { networkPrefix } from '../../infra/security/ip-prefix.js';
import { clientIpKey, createRateLimiter } from './rate-limit.js';

interface Window {
  windowMs: number;
  limit: number;
}

/** Limits from ADR-0012 / ARCHITECTURE 5. Tests override individual windows. */
export interface AuthLimits {
  /** Failed logins per IP + email. */
  loginPerIpEmail: Window;
  /** All logins per IP. */
  loginPerIp: Window;
  /** Failed logins per account across all IPs (distributed credential stuffing): lockout. */
  loginPerAccount: Window;
  signupPerIp: Window;
  /** Sign-ups per IPv4 /24 or IPv6 /56 network (rotating addresses inside one network, FC-M1). */
  signupPerNetwork: Window;
  /** Sign-ups across all clients (bounds new-account mail volume however many networks, FC-M1). */
  signupGlobal: Window;
  forgotPerIpEmail: Window;
  forgotPerIp: Window;
  /** Token-bearing public routes (verify, reset, invite preview/accept-new) per IP. */
  tokenPerIp: Window;
  /** Cookie routes (refresh, logout) per IP. */
  refreshPerIp: Window;
  /** Per authenticated principal (user or API key). */
  perPrincipal: Window;
  perWorkspace: Window;
  /** Sensitive authenticated actions (resend verification, change password) per user. */
  sensitivePerUser: Window;
  /** Profile edits (display name) per user: each one fans out to every workspace of the user. */
  profilePerUser: Window;
}

const MIN = 60_000;
export const DEFAULT_AUTH_LIMITS: AuthLimits = {
  loginPerIpEmail: { windowMs: 15 * MIN, limit: 10 },
  loginPerIp: { windowMs: 15 * MIN, limit: 100 },
  loginPerAccount: { windowMs: 60 * MIN, limit: 20 },
  signupPerIp: { windowMs: 60 * MIN, limit: 20 },
  signupPerNetwork: { windowMs: 60 * MIN, limit: 40 },
  signupGlobal: { windowMs: 60 * MIN, limit: 300 },
  forgotPerIpEmail: { windowMs: 60 * MIN, limit: 5 },
  forgotPerIp: { windowMs: 60 * MIN, limit: 30 },
  tokenPerIp: { windowMs: 15 * MIN, limit: 30 },
  refreshPerIp: { windowMs: 15 * MIN, limit: 300 },
  perPrincipal: { windowMs: MIN, limit: 600 },
  perWorkspace: { windowMs: MIN, limit: 3_000 },
  sensitivePerUser: { windowMs: 60 * MIN, limit: 10 },
  profilePerUser: { windowMs: 60 * MIN, limit: 20 },
};

/**
 * Multiplies every limit by `scale` (test-only AUTH_RATE_LIMIT_SCALE, refused outside
 * NODE_ENV=test by config validation); windows stay the same.
 */
export function scaleAuthLimits(limits: AuthLimits, scale: number): AuthLimits {
  if (scale === 1) return limits;
  const out = { ...limits };
  for (const k of Object.keys(out) as (keyof AuthLimits)[]) {
    out[k] = { ...out[k], limit: Math.max(1, Math.round(out[k].limit * scale)) };
  }
  return out;
}

/** Canonical email from an unvalidated body, so `A@x.com` and `a@x.com` share one bucket. */
function bodyEmail(req: Request): string {
  const raw: unknown = (req.body as { email?: unknown } | undefined)?.email;
  if (typeof raw !== 'string') return '-';
  return raw.trim().normalize('NFC').toLowerCase().slice(0, 254);
}

function principalKey(req: Request): string {
  const p = (req.res?.locals as { principal?: Principal } | undefined)?.principal;
  if (!p) return `ip:${clientIpKey(req)}`;
  return p.kind === 'user' ? `u:${p.userId}` : `k:${p.keyId}`;
}

function workspaceKey(req: Request): string {
  const ws = req.params['workspaceId'];
  return typeof ws === 'string' ? ws : '-';
}

export interface AuthLimiters {
  login: RequestHandler[];
  signup: RequestHandler[];
  forgot: RequestHandler[];
  token: RequestHandler[];
  refresh: RequestHandler[];
  principal: RequestHandler;
  workspace: RequestHandler;
  sensitive: RequestHandler[];
  profile: RequestHandler[];
}

/**
 * Builds the limiter instances (each with its own in-process store, ADR-0012). The
 * per-account login limiter counts failures for every email, registered or not, so a locked
 * response never reveals whether an account exists; it is skipped for networks the account has
 * signed in from before, so failures sprayed from elsewhere cannot lock the owner out (M3).
 */
export function createAuthLimiters(
  limits: AuthLimits = DEFAULT_AUTH_LIMITS,
  opts: {
    /** True when the account has signed in from this client's network before (review M3). */
    isKnownNetwork?: (email: string, ip: string | undefined) => Promise<boolean>;
  } = {},
): AuthLimiters {
  const ipEmail = (req: Request) => `${clientIpKey(req)}|${bodyEmail(req)}`;
  const known = opts.isKnownNetwork;
  return {
    login: [
      createRateLimiter({ name: 'login-ip', ...limits.loginPerIp }),
      createRateLimiter({
        name: 'login-ip-email',
        ...limits.loginPerIpEmail,
        key: ipEmail,
        skipSuccessfulRequests: true,
      }),
      createRateLimiter({
        name: 'login-account',
        ...limits.loginPerAccount,
        key: bodyEmail,
        skipSuccessfulRequests: true,
        // The account bucket never locks the owner out of a network they used before.
        ...(known ? { skip: (req: Request) => known(bodyEmail(req), req.ip) } : {}),
      }),
    ],
    // Narrowest first, so a request refused per address or network does not use global capacity.
    signup: [
      createRateLimiter({ name: 'signup-ip', ...limits.signupPerIp }),
      createRateLimiter({
        name: 'signup-net',
        ...limits.signupPerNetwork,
        key: (req) => networkPrefix(req.ip),
      }),
      createRateLimiter({ name: 'signup-global', ...limits.signupGlobal, key: () => 'all' }),
    ],
    forgot: [
      createRateLimiter({ name: 'forgot-ip', ...limits.forgotPerIp }),
      createRateLimiter({ name: 'forgot-ip-email', ...limits.forgotPerIpEmail, key: ipEmail }),
    ],
    token: [createRateLimiter({ name: 'token-ip', ...limits.tokenPerIp })],
    refresh: [createRateLimiter({ name: 'refresh-ip', ...limits.refreshPerIp })],
    principal: createRateLimiter({ name: 'principal', ...limits.perPrincipal, key: principalKey }),
    workspace: createRateLimiter({ name: 'workspace', ...limits.perWorkspace, key: workspaceKey }),
    sensitive: [
      createRateLimiter({ name: 'sensitive-user', ...limits.sensitivePerUser, key: principalKey }),
    ],
    profile: [
      createRateLimiter({ name: 'profile-user', ...limits.profilePerUser, key: principalKey }),
    ],
  };
}
