import type { Request, RequestHandler } from 'express';
import { rateLimit, type Store } from 'express-rate-limit';
import { AppError } from '../errors.js';

export interface RateLimitOptions {
  /** Limiter name, used as the key prefix so limiters never share counters. */
  name: string;
  windowMs: number;
  limit: number;
  /** Derives the bucket key (IP, user id, workspace id). Defaults to the client IP. */
  key?: (req: Request) => string;
  store?: Store;
}

/**
 * Fixed-window limiter that reports violations through the central error handler, so
 * 429 responses use the standard error envelope plus IETF RateLimit headers.
 * The default store is in-process; see ADR-0012 for the shared-store plan.
 */
export function createRateLimiter(opts: RateLimitOptions): RequestHandler {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    identifier: opts.name,
    ...(opts.store ? { store: opts.store } : {}),
    ...(opts.key
      ? { keyGenerator: (req: Request) => `${opts.name}:${opts.key?.(req) ?? ''}` }
      : {}),
    handler: (_req, _res, next) => {
      next(new AppError(429, 'RATE_LIMITED', 'Too many requests, retry later'));
    },
  });
}
