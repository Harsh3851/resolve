import type { HealthResponse, ReadinessResponse } from '@resolve/shared';
import { Router } from 'express';
import { runReadiness, type ReadinessCheck } from '../../infra/readiness.js';

export interface HealthRouteDeps {
  version: string;
  readiness: readonly ReadinessCheck[];
  readinessTimeoutMs: number;
  isDraining: () => boolean;
}

export function healthRouter(deps: HealthRouteDeps): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    const body: HealthResponse = {
      status: 'ok',
      service: 'resolve-api',
      version: deps.version,
      uptimeSeconds: Math.round(process.uptime() * 1000) / 1000,
      time: new Date().toISOString(),
    };
    res.set('Cache-Control', 'no-store').json(body);
  });

  router.get('/ready', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (deps.isDraining()) {
      const body: ReadinessResponse = { status: 'draining', checks: {} };
      res.status(503).json(body);
      return;
    }
    const report = await runReadiness(deps.readiness, deps.readinessTimeoutMs);
    for (const f of report.failures) {
      req.log.warn({ dependency: f.name, err: f.error }, 'readiness check failed');
    }
    const body: ReadinessResponse = {
      status: report.ready ? 'ready' : 'not_ready',
      checks: report.checks,
    };
    res.status(report.ready ? 200 : 503).json(body);
  });

  return router;
}
