import { CONTRACTS, type DemoSessionResponse } from '@resolve/shared';
import type { RequestHandler } from 'express';
import type { Bind } from '../../http/contract-route.js';
import { requestMeta, userContext } from '../../http/middleware/auth.js';
import { createRateLimiter } from '../../http/middleware/rate-limit.js';
import { setSessionCookies } from '../auth/session-cookies.js';
import { DemoRefusal, type DemoService } from './service.js';

export interface DemoRouteOptions {
  /** Allowlisted Origin (as for the cookie routes): other sites cannot start demos for visitors. */
  originCheck: RequestHandler;
  /** In-process first gate per client network before the durable limits (default 10/min). */
  perIpPerMinute?: number;
}

export function registerDemoRoutes(bind: Bind, demo: DemoService, opts: DemoRouteOptions): void {
  const limiter = createRateLimiter({
    name: 'demo',
    windowMs: 60_000,
    limit: opts.perIpPerMinute ?? 10,
  });

  bind(CONTRACTS.createDemoSession, [opts.originCheck, limiter], async (_input, req, res) => {
    try {
      const created = await demo.create(requestMeta(req));
      const { issued } = created;
      setSessionCookies(res, issued.refreshToken, issued.csrfToken, issued.expiresAt);
      const body: DemoSessionResponse = {
        session: issued.response,
        demo: { workspaceId: created.workspaceId, expiresAt: created.expiresAt.toISOString() },
      };
      res.set('Cache-Control', 'no-store').status(201).json(body);
    } catch (err) {
      if (err instanceof DemoRefusal) {
        res.set('Retry-After', String(err.retryAfterSeconds));
        throw err.error;
      }
      throw err;
    }
  });

  bind(CONTRACTS.getDemoSession, [], async (_input, req, res) => {
    const ctx = userContext(req, res);
    res.set('Cache-Control', 'no-store').json(await demo.status(ctx.userId));
  });
}
