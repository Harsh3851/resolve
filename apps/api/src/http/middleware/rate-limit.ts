import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit, type Store } from 'express-rate-limit';
import { AppError } from '../errors.js';

/** IPv6 clients usually control a /64 or /56; key them by /56 so one client is one bucket. */
export const IPV6_SUBNET = 56;

export interface RateLimitOptions {
  /** Limiter name, used as the key prefix so limiters never share counters. */
  name: string;
  windowMs: number;
  limit: number;
  /** Derives the bucket key (user id, workspace id). Defaults to the client IP (/56 for IPv6). */
  key?: (req: Request) => string;
  store?: Store;
  /** Count only failed requests (status >= 400), e.g. login attempts per account. */
  skipSuccessfulRequests?: boolean;
  /** Requests for which this limiter does not apply at all. */
  skip?: (req: Request) => boolean | Promise<boolean>;
}

/** Client IP bucket key, collapsing IPv6 addresses to their /56 prefix. */
export function clientIpKey(req: Request): string {
  return ipKeyGenerator(req.ip ?? 'unknown', IPV6_SUBNET);
}

/**
 * Fixed-window limiter that reports violations through the central error handler, so
 * 429 responses use the standard error envelope plus IETF RateLimit headers.
 * The default store is in-process; see ADR-0012 for the shared-store plan.
 */
export function createRateLimiter(opts: RateLimitOptions): RequestHandler {
  const key = opts.key ?? clientIpKey;
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    identifier: opts.name,
    ...(opts.store ? { store: opts.store } : {}),
    ...(opts.skipSuccessfulRequests
      ? {
          skipSuccessfulRequests: true,
          // Overload (503) is not a failed attempt: it must not feed lockout buckets (RL3).
          requestWasSuccessful: (
            _req: Request,
            res: { statusCode: number; locals: { credentialChecked?: boolean } },
          ) => res.statusCode < 400 || (res.statusCode === 503 && !res.locals.credentialChecked),
        }
      : {}),
    ...(opts.skip ? { skip: opts.skip } : {}),
    keyGenerator: (req: Request) => `${opts.name}:${key(req)}`,
    handler: (_req, _res, next) => {
      next(new AppError(429, 'RATE_LIMITED', 'Too many requests, retry later'));
    },
  });
}
