import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { AuditService } from './service.js';

export function registerAuditRoutes(bind: Bind, audit: AuditService): void {
  bind(CONTRACTS.listAuditLogs, [], async ({ query }, _req, res) => {
    res.json(await audit.list(tenantContext(res), query));
  });
}
