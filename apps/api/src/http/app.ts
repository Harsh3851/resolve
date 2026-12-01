import express, { type Express, type Router } from 'express';
import type { Logger } from 'pino';
import type { Config } from '../config/config.js';
import type { ReadinessCheck } from '../infra/readiness.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { edgeRequestCounter, proxyGate } from './middleware/proxy-gate.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { requestContext } from './middleware/request-context.js';
import { corsAllowlist, securityHeaders } from './middleware/security.js';
import { healthRouter } from './routes/health.js';

/** A router that must see the unparsed body (signed inbound webhooks). */
export interface RawRoute {
  path: string;
  router: Router;
}

export interface AppDeps {
  config: Pick<Config, 'trustProxy' | 'corsOrigins' | 'rateLimit' | 'readinessTimeoutMs'> & {
    /** Edge-proxy shared secret (ADR-0016); omitted in development and tests. */
    proxySecret?: string | undefined;
  };
  logger: Logger;
  version: string;
  readiness: readonly ReadinessCheck[];
  isDraining: () => boolean;
  /** Mounted before the global JSON parser; each router installs its own (raw) body parser. */
  rawRoutes?: readonly RawRoute[];
  /** Feature routers mounted under /api/v1 after JSON parsing. */
  routes?: readonly RawRoute[];
  /** Called once per request that came through the edge proxy (Pages Functions quota, RS-M5). */
  onEdgeRequest?: () => void;
}

export const JSON_BODY_LIMIT = '1mb';

/** Builds the Express app. Pure: no listening, no connections opened. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', deps.config.trustProxy);
  app.set('etag', false);
  // One spelling per route: `/API/v1/Workspaces/` is not `/api/v1/workspaces` (release RS-H1).
  app.set('case sensitive routing', true);
  app.set('strict routing', true);

  app.use(requestContext(deps.logger));
  app.use(securityHeaders());
  app.use(edgeRequestCounter(deps.config.proxySecret, deps.onEdgeRequest));

  // Probes stay outside rate limiting and body parsing.
  app.use(
    healthRouter({
      version: deps.version,
      readiness: deps.readiness,
      readinessTimeoutMs: deps.config.readinessTimeoutMs,
      isDraining: deps.isDraining,
    }),
  );

  // Production: only the edge proxy may call the API; it supplies the real client IP.
  app.use(proxyGate(deps.config.proxySecret));

  // Coarse per-IP DoS ceiling, before CORS so preflight floods are limited too (ADR-0012).
  app.use(
    createRateLimiter({
      name: 'ip',
      windowMs: deps.config.rateLimit.windowMs,
      limit: deps.config.rateLimit.maxPerIp,
    }),
  );
  app.use(corsAllowlist(deps.config.corsOrigins));

  for (const r of deps.rawRoutes ?? []) app.use(r.path, r.router);

  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  const api = express.Router({ caseSensitive: true, strict: true });
  for (const r of deps.routes ?? []) api.use(r.path, r.router);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
