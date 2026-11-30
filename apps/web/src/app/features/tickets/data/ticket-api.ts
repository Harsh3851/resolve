import { Injectable, inject } from '@angular/core';
import {
  type BulkAction,
  type CreateSavedViewRequest,
  quarantineListResponseSchema,
  releaseQuarantineResponseSchema,
  savedViewListResponseSchema,
  savedViewResponseSchema,
  ticketCountsResponseSchema,
  type CreateChannelRequest,
  type CreateTicketRequest,
  type ReplyRequest,
  type TicketPriority,
  type UpdateTicketRequest,
  type UpsertSlaPolicyRequest,
  bulkTicketsResponseSchema,
  channelListResponseSchema,
  channelWithSecretsResponseSchema,
  messageResponseSchema,
  messageResultSchema,
  slaPolicyListResponseSchema,
  slaPolicySchema,
  ticketDetailResponseSchema,
  ticketListResponseSchema,
  ticketSchema,
} from '@resolve/shared';
import { type Observable } from 'rxjs';
import { ApiClient } from '../../../core/api/api-client';
import { endpoint } from '../../../core/identity/endpoints';

/** Typed calls for the Phase 3 ticket, SLA policy and email channel contracts. */
@Injectable({ providedIn: 'root' })
export class TicketApi {
  private readonly api = inject(ApiClient);

  list(workspaceId: string, params: Record<string, string>) {
    return this.api.get(endpoint('listTickets', { workspaceId }), ticketListResponseSchema, {
      params,
    });
  }

  get(workspaceId: string, ticketId: string) {
    return this.api.get(
      endpoint('getTicket', { workspaceId, ticketId }),
      ticketDetailResponseSchema,
    );
  }

  /** One message (live events carry only a summary). */
  message(workspaceId: string, ticketId: string, messageId: string) {
    return this.api.get(
      endpoint('getTicketMessage', { workspaceId, ticketId, messageId }),
      messageResponseSchema,
    );
  }

  /** Tells a widget visitor that an agent is typing (the API throttles and ignores other channels). */
  typing(workspaceId: string, ticketId: string): Observable<void> {
    return this.api.send('post', endpoint('sendTicketTyping', { workspaceId, ticketId }));
  }

  /** Badge counts (cached ~5 s by the API). */
  counts(workspaceId: string) {
    return this.api.get(endpoint('countTickets', { workspaceId }), ticketCountsResponseSchema);
  }

  views(workspaceId: string) {
    return this.api.get(endpoint('listSavedViews', { workspaceId }), savedViewListResponseSchema);
  }

  createView(workspaceId: string, body: CreateSavedViewRequest) {
    return this.api.post(
      endpoint('createSavedView', { workspaceId }),
      body,
      savedViewResponseSchema,
    );
  }

  deleteView(workspaceId: string, viewId: string): Observable<void> {
    return this.api.send('delete', endpoint('deleteSavedView', { workspaceId, viewId }));
  }

  quarantine(workspaceId: string, before?: string) {
    return this.api.get(
      endpoint('listInboundQuarantine', { workspaceId }),
      quarantineListResponseSchema,
      {
        params: { limit: '50', ...(before ? { before } : {}) },
      },
    );
  }

  releaseQuarantine(workspaceId: string, quarantineId: string) {
    return this.api.post(
      endpoint('releaseInboundQuarantine', { workspaceId, quarantineId }),
      {},
      releaseQuarantineResponseSchema,
    );
  }

  create(workspaceId: string, body: CreateTicketRequest) {
    return this.api.post(endpoint('createTicket', { workspaceId }), body, ticketSchema);
  }

  update(workspaceId: string, ticketId: string, body: UpdateTicketRequest) {
    return this.api.patch(endpoint('updateTicket', { workspaceId, ticketId }), body, ticketSchema);
  }

  assign(workspaceId: string, ticketId: string, assigneeId: string | null) {
    return this.api.post(
      endpoint('assignTicket', { workspaceId, ticketId }),
      { assigneeId },
      ticketSchema,
    );
  }

  reply(workspaceId: string, ticketId: string, body: ReplyRequest) {
    return this.api.post(
      endpoint('replyToTicket', { workspaceId, ticketId }),
      body,
      messageResultSchema,
    );
  }

  note(workspaceId: string, ticketId: string, text: string) {
    return this.api.post(
      endpoint('addTicketNote', { workspaceId, ticketId }),
      { text },
      messageResultSchema,
    );
  }

  retryDelivery(workspaceId: string, ticketId: string, messageId: string) {
    return this.api.post(
      endpoint('retryMessageDelivery', { workspaceId, ticketId, messageId }),
      {},
      messageResultSchema,
    );
  }

  merge(workspaceId: string, ticketId: string, sourceTicketIds: readonly string[]) {
    return this.api.post(
      endpoint('mergeTickets', { workspaceId, ticketId }),
      { sourceTicketIds },
      ticketSchema,
    );
  }

  bulk(workspaceId: string, ticketIds: readonly string[], action: BulkAction) {
    return this.api.post(
      endpoint('bulkUpdateTickets', { workspaceId }),
      { ticketIds, action },
      bulkTicketsResponseSchema,
    );
  }

  slaPolicies(workspaceId: string) {
    return this.api.get(endpoint('listSlaPolicies', { workspaceId }), slaPolicyListResponseSchema);
  }

  upsertSlaPolicy(workspaceId: string, priority: TicketPriority, body: UpsertSlaPolicyRequest) {
    return this.api.put(
      endpoint('upsertSlaPolicy', { workspaceId, priority }),
      body,
      slaPolicySchema,
    );
  }

  deleteSlaPolicy(workspaceId: string, priority: TicketPriority): Observable<void> {
    return this.api.send('delete', endpoint('deleteSlaPolicy', { workspaceId, priority }));
  }

  channels(workspaceId: string) {
    return this.api.get(endpoint('listChannels', { workspaceId }), channelListResponseSchema);
  }

  createChannel(workspaceId: string, body: CreateChannelRequest) {
    return this.api.post(
      endpoint('createChannel', { workspaceId }),
      body,
      channelWithSecretsResponseSchema,
    );
  }

  rotateChannel(workspaceId: string, channelId: string) {
    return this.api.post(
      endpoint('rotateChannelSecrets', { workspaceId, channelId }),
      {},
      channelWithSecretsResponseSchema,
    );
  }

  deleteChannel(workspaceId: string, channelId: string): Observable<void> {
    return this.api.send('delete', endpoint('deleteChannel', { workspaceId, channelId }));
  }
}
