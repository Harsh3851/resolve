import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { ApiKeysService } from './service.js';

export function registerApiKeyRoutes(bind: Bind, apiKeys: ApiKeysService): void {
  bind(CONTRACTS.listApiKeys, [], async ({ query }, _req, res) => {
    res.json(await apiKeys.list(tenantContext(res), query));
  });

  bind(CONTRACTS.createApiKey, [], async ({ body }, _req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .status(201)
      .json(await apiKeys.create(tenantContext(res), body));
  });

  bind(CONTRACTS.revokeApiKey, [], async ({ params }, _req, res) => {
    await apiKeys.revoke(tenantContext(res), params.keyId);
    res.status(204).end();
  });
}
