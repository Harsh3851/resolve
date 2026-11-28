import type { HealthResponse, ReadinessResponse } from '@resolve/shared';
import { Router } from 'express';
import { runReadiness, type ReadinessCheck, type ReadinessReport } from '../../infra/readiness.js';

export interface HealthRouteDeps {
  version: string;
  readiness: readonly ReadinessCheck[];
  readinessTimeoutMs: number;
  isDraining: () => boolean;
  /** Reuse window for readiness results so probe bursts do not multiply DB load. */
  readinessCacheMs?: number;
}

export function healthRouter(deps: HealthRouteDeps): Router {
  const router = Router();
  const cacheMs = deps.readinessCacheMs ?? 1_000;
  let inflight: Promise<ReadinessReport> | undefined;
  let cached: { at: number; report: ReadinessReport } | undefined;

  // Single-flight: concurrent probes share one run; results are reused for `cacheMs`.
  const readiness = (): { report: Promise<ReadinessReport>; fresh: boolean } => {
    if (cached && Date.now() - cached.at < cacheMs) {
      return { report: Promise.resolve(cached.report), fresh: false };
    }
    if (inflight) return { report: inflight, fresh: false };
    const run = runReadiness(deps.readiness, deps.readinessTimeoutMs).then((report) => {
      cached = { at: Date.now(), report };
      return report;
    });
    inflight = run;
    void run.finally(() => {
      inflight = undefined;
    });
    return { report: run, fresh: true };
  };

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
    const { report: pending, fresh } = readiness();
    const report = await pending;
    if (fresh) {
      for (const f of report.failures) {
        req.log.warn({ dependency: f.name, err: f.error }, 'readiness check failed');
      }
    }
    const body: ReadinessResponse = {
      status: report.ready ? 'ready' : 'not_ready',
      checks: report.checks,
    };
    res.status(report.ready ? 200 : 503).json(body);
  });

  return router;
}
