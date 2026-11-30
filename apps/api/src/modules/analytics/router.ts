import { CONTRACTS } from '@resolve/shared';
import type { Response } from 'express';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import { createRateLimiter } from '../../http/middleware/rate-limit.js';
import type { AnalyticsService } from './service.js';

function sendCsv(res: Response, name: string, body: string): void {
  res
    .status(200)
    .set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    .send(body);
}

export function registerAnalyticsRoutes(
  bind: Bind,
  analytics: AnalyticsService,
  opts: { csatPerMinute?: number } = {},
): void {
  bind(CONTRACTS.getAnalyticsSettings, [], async (_input, _req, res) => {
    res.json(await analytics.settings(tenantContext(res).workspaceId));
  });

  bind(CONTRACTS.updateAnalyticsSettings, [], async ({ body }, _req, res) => {
    res.json(await analytics.updateSettings(tenantContext(res), body));
  });

  bind(CONTRACTS.listAnalyticsDays, [], async ({ query }, _req, res) => {
    res.json(await analytics.days(tenantContext(res), query));
  });

  bind(CONTRACTS.getAnalyticsSummary, [], async ({ query }, _req, res) => {
    res.json(await analytics.summary(tenantContext(res), query));
  });

  bind(CONTRACTS.exportAnalyticsDays, [], async ({ query }, _req, res) => {
    sendCsv(
      res,
      `analytics-${query.from}-${query.to}.csv`,
      await analytics.daysCsv(tenantContext(res), query),
    );
  });

  bind(CONTRACTS.exportCsatResponses, [], async ({ query }, _req, res) => {
    sendCsv(
      res,
      `csat-${query.from}-${query.to}.csv`,
      await analytics.csatCsv(tenantContext(res), query),
    );
  });

  bind(CONTRACTS.rebuildAnalytics, [], async ({ body }, _req, res) => {
    await analytics.rebuild(tenantContext(res), body);
    res.status(202).json({ queued: true });
  });

  // Public survey links: rate limited per IP; tokens are HMAC-signed and single-use.
  const csatLimiter = createRateLimiter({
    name: 'csat',
    windowMs: 60_000,
    limit: opts.csatPerMinute ?? 30,
  });
  bind(CONTRACTS.getCsatSurvey, [csatLimiter], async ({ params }, _req, res) => {
    res.set('Cache-Control', 'no-store').json(await analytics.survey(params.token));
  });

  bind(CONTRACTS.submitCsat, [csatLimiter], async ({ params, body }, _req, res) => {
    await analytics.submit(params.token, body);
    res.status(204).end();
  });
}
