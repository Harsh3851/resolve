import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { RequestHandler } from 'express';
import { AppError } from '../errors.js';

export const PROXY_SECRET_HEADER = 'x-resolve-proxy-secret';
export const CLIENT_IP_HEADER = 'x-resolve-client-ip';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Only the edge proxy (Cloudflare Pages Function in production, nginx when self-hosted) may
 * reach the API (ADR-0016). It proves itself with a shared secret and supplies the real client
 * IP, which then replaces `req.ip` for rate limiting and logs. Without a configured secret
 * (development, tests) requests pass through unchanged.
 */
export function proxyGate(secret: string | undefined): RequestHandler {
  if (!secret) {
    return (_req, _res, next) => {
      next();
    };
  }
  const expected = digest(secret);
  return (req, _res, next) => {
    const presented = req.headers[PROXY_SECRET_HEADER];
    const clientIp = req.headers[CLIENT_IP_HEADER];
    const trusted = typeof presented === 'string' && timingSafeEqual(digest(presented), expected);
    if (!trusted || typeof clientIp !== 'string' || isIP(clientIp) === 0) {
      next(new AppError(403, 'FORBIDDEN', 'Direct access is not allowed'));
      return;
    }
    Object.defineProperty(req, 'ip', { value: clientIp, configurable: true, enumerable: true });
    next();
  };
}

/**
 * Counts requests that came through the edge proxy, /health included (each one is a Pages
 * Function invocation against the free daily quota, release security RS-M5). Runs before the
 * health router; requests without the valid secret are not counted. No secret: a no-op.
 */
export function edgeRequestCounter(
  secret: string | undefined,
  onRequest: (() => void) | undefined,
): RequestHandler {
  if (!secret || !onRequest) {
    return (_req, _res, next) => {
      next();
    };
  }
  const expected = digest(secret);
  return (req, _res, next) => {
    const presented = req.headers[PROXY_SECRET_HEADER];
    if (typeof presented === 'string' && timingSafeEqual(digest(presented), expected)) {
      onRequest();
    }
    next();
  };
}
