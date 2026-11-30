import cors from 'cors';
import type { RequestHandler } from 'express';
import helmet from 'helmet';

/** Strict defaults: the API serves JSON only, so the CSP denies everything. */
export function securityHeaders(): RequestHandler {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
  });
}

/**
 * CORS allowlist. Requests without an Origin header (same-origin, server-to-server, probes)
 * pass through; browser requests from unlisted origins get no CORS headers and are blocked
 * by the browser. Credentials are allowed only for listed origins.
 */
export function corsAllowlist(origins: readonly string[]): RequestHandler {
  const allowed = new Set(origins);
  const dashboard = cors({
    origin: (origin, callback) => {
      callback(null, origin === undefined || allowed.has(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-Id',
      'X-CSRF-Token',
      'Last-Event-ID',
    ],
    exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
    maxAge: 600,
  });
  // The public chat-widget API (Phase 7) is called from customers' sites: it answers CORS itself,
  // per workspace and without credentials (modules/widget/router.ts).
  return (req, res, next) => {
    if (req.path.startsWith('/api/v1/widget/')) {
      next();
      return;
    }
    dashboard(req, res, next);
  };
}
