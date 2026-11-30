import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { WebhooksService } from './service.js';

export function registerWebhookRoutes(bind: Bind, webhooks: WebhooksService): void {
  bind(CONTRACTS.listWebhookEndpoints, [], async (_input, _req, res) => {
    res.json({ endpoints: await webhooks.list(tenantContext(res)) });
  });

  bind(CONTRACTS.createWebhookEndpoint, [], async ({ body }, _req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .status(201)
      .json(await webhooks.create(tenantContext(res), body));
  });

  bind(CONTRACTS.updateWebhookEndpoint, [], async ({ params, body }, _req, res) => {
    res.json(await webhooks.update(tenantContext(res), params.endpointId, body));
  });

  bind(CONTRACTS.deleteWebhookEndpoint, [], async ({ params }, _req, res) => {
    await webhooks.delete(tenantContext(res), params.endpointId);
    res.status(204).end();
  });

  bind(CONTRACTS.rotateWebhookSecret, [], async ({ params }, _req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .json(await webhooks.rotate(tenantContext(res), params.endpointId));
  });

  bind(CONTRACTS.testWebhookEndpoint, [], async ({ params }, _req, res) => {
    res.json({ delivery: await webhooks.ping(tenantContext(res), params.endpointId) });
  });

  bind(CONTRACTS.listWebhookDeliveries, [], async ({ params, query }, _req, res) => {
    res.json(await webhooks.listDeliveries(tenantContext(res), params.endpointId, query));
  });

  bind(CONTRACTS.getWebhookDelivery, [], async ({ params }, _req, res) => {
    res.json({
      delivery: await webhooks.getDelivery(
        tenantContext(res),
        params.endpointId,
        params.deliveryId,
      ),
    });
  });

  bind(CONTRACTS.redeliverWebhook, [], async ({ params }, _req, res) => {
    res.json({
      delivery: await webhooks.redeliver(tenantContext(res), params.endpointId, params.deliveryId),
    });
  });
}
