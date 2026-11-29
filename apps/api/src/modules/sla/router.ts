import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { SlaService } from './service.js';

export function registerSlaRoutes(bind: Bind, sla: SlaService): void {
  bind(CONTRACTS.listSlaPolicies, [], async (_input, _req, res) => {
    res.json(await sla.list(tenantContext(res)));
  });

  bind(CONTRACTS.upsertSlaPolicy, [], async ({ params, body }, _req, res) => {
    res.json(await sla.upsert(tenantContext(res), params.priority, body));
  });

  bind(CONTRACTS.deleteSlaPolicy, [], async ({ params }, _req, res) => {
    await sla.delete(tenantContext(res), params.priority);
    res.status(204).end();
  });
}
