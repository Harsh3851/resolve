import { Injectable, inject } from '@angular/core';
import {
  type CreateWebhookEndpointRequest,
  type UpdateWebhookEndpointRequest,
  type WEBHOOK_DELIVERY_STATUSES,
  webhookDeliveryListResponseSchema,
  webhookDeliveryResponseSchema,
  webhookEndpointListResponseSchema,
  webhookEndpointSchema,
  webhookEndpointWithSecretResponseSchema,
} from '@resolve/shared';
import { type Observable } from 'rxjs';
import { ApiClient } from '../../../core/api/api-client';
import { endpoint } from '../../../core/identity/endpoints';

export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

/** Typed calls for the outbound webhook contracts (packages/shared/src/api/integrations.ts). */
@Injectable({ providedIn: 'root' })
export class WebhooksApi {
  private readonly api = inject(ApiClient);

  list(workspaceId: string) {
    return this.api.get(
      endpoint('listWebhookEndpoints', { workspaceId }),
      webhookEndpointListResponseSchema,
    );
  }

  /** The response carries the signing secret: the only time it is shown. */
  create(workspaceId: string, body: CreateWebhookEndpointRequest) {
    return this.api.post(
      endpoint('createWebhookEndpoint', { workspaceId }),
      body,
      webhookEndpointWithSecretResponseSchema,
    );
  }

  update(workspaceId: string, endpointId: string, body: UpdateWebhookEndpointRequest) {
    return this.api.patch(
      endpoint('updateWebhookEndpoint', { workspaceId, endpointId }),
      body,
      webhookEndpointSchema,
    );
  }

  delete(workspaceId: string, endpointId: string): Observable<void> {
    return this.api.send('delete', endpoint('deleteWebhookEndpoint', { workspaceId, endpointId }));
  }

  rotate(workspaceId: string, endpointId: string) {
    return this.api.post(
      endpoint('rotateWebhookSecret', { workspaceId, endpointId }),
      {},
      webhookEndpointWithSecretResponseSchema,
    );
  }

  test(workspaceId: string, endpointId: string) {
    return this.api.post(
      endpoint('testWebhookEndpoint', { workspaceId, endpointId }),
      {},
      webhookDeliveryResponseSchema,
    );
  }

  deliveries(
    workspaceId: string,
    endpointId: string,
    query: { status?: WebhookDeliveryStatus; before?: string } = {},
  ) {
    return this.api.get(
      endpoint('listWebhookDeliveries', { workspaceId, endpointId }),
      webhookDeliveryListResponseSchema,
      {
        params: {
          limit: 25,
          ...(query.status ? { status: query.status } : {}),
          ...(query.before ? { before: query.before } : {}),
        },
      },
    );
  }

  delivery(workspaceId: string, endpointId: string, deliveryId: string) {
    return this.api.get(
      endpoint('getWebhookDelivery', { workspaceId, endpointId, deliveryId }),
      webhookDeliveryResponseSchema,
    );
  }

  redeliver(workspaceId: string, endpointId: string, deliveryId: string) {
    return this.api.post(
      endpoint('redeliverWebhook', { workspaceId, endpointId, deliveryId }),
      {},
      webhookDeliveryResponseSchema,
    );
  }
}
