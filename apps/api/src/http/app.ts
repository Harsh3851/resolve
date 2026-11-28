import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { Config } from '../config/config.js';
import type { ReadinessCheck } from '../infra/readiness.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { requestContext } from './middleware/request-context.js';
import { corsAllowlist, securityHeaders } from './middleware/security.js';
import { healthRouter } from './routes/health.js';

export interface AppDeps {
  config: Pick<Config, 'trustProxy' | 'corsOrigins' | 'rateLimit' | 'readinessTimeoutMs'>;
  logger: Logger;
  version: string;
  readiness: readonly ReadinessCheck[];
  isDraining: () => boolean;
}

export const JSON_BODY_LIMIT = '1mb';

/** Builds the Express app. Pure: no listening, no connections opened. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', deps.config.trustProxy);
  app.set('etag', false);

  app.use(requestContext(deps.logger));
  app.use(securityHeaders());
  app.use(corsAllowlist(deps.config.corsOrigins));

  // Probes stay outside rate limiting and body parsing.
  app.use(
    healthRouter({
      version: deps.version,
      readiness: deps.readiness,
      readinessTimeoutMs: deps.config.readinessTimeoutMs,
      isDraining: deps.isDraining,
    }),
  );

  app.use(
    createRateLimiter({
      name: 'ip',
      windowMs: deps.config.rateLimit.windowMs,
      limit: deps.config.rateLimit.maxPerIp,
    }),
  );
  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  // Feature routers mount under /api/v1 from Phase 2 onwards.
  const api = express.Router();
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
