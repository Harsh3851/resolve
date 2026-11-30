import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { TicketsService } from '../tickets/service.js';
import type { SavedViewsService } from './service.js';

export function registerSavedViewRoutes(
  bind: Bind,
  views: SavedViewsService,
  tickets: TicketsService,
): void {
  bind(CONTRACTS.listSavedViews, [], async (_input, _req, res) => {
    res.json({ views: await views.visible(tenantContext(res)) });
  });

  bind(CONTRACTS.createSavedView, [], async ({ body }, _req, res) => {
    res.status(201).json({ view: await views.create(tenantContext(res), body) });
  });

  bind(CONTRACTS.updateSavedView, [], async ({ params, body }, _req, res) => {
    res.json({ view: await views.update(tenantContext(res), params.viewId, body) });
  });

  bind(CONTRACTS.deleteSavedView, [], async ({ params }, _req, res) => {
    await views.delete(tenantContext(res), params.viewId);
    res.status(204).end();
  });

  bind(CONTRACTS.countTickets, [], async (_input, _req, res) => {
    const ctx = tenantContext(res);
    const visible = await views.visible(ctx);
    res.set('Cache-Control', 'private, max-age=5').json(
      await tickets.counts(
        ctx,
        visible.map((v) => ({ id: v.id, filters: v.filters })),
      ),
    );
  });
}
