import { Injectable, inject } from '@angular/core';
import {
  type TicketDeleteReason,
  bulkDeleteTicketsResponseSchema,
  ticketSchema,
  ticketTrashResponseSchema,
  trashedTicketSchema,
} from '@resolve/shared';
import { type Observable } from 'rxjs';
import { ApiClient } from '../../../core/api/api-client';
import { endpoint } from '../../../core/identity/endpoints';

/** Typed calls for per-ticket delete, the trash, restore and "delete permanently now". */
@Injectable({ providedIn: 'root' })
export class TicketTrashApi {
  private readonly api = inject(ApiClient);

  delete(workspaceId: string, ticketId: string, reason: TicketDeleteReason = 'deleted') {
    return this.api.delete(
      endpoint('deleteTicket', { workspaceId, ticketId }),
      trashedTicketSchema,
      {
        params: { reason },
      },
    );
  }

  bulkDelete(workspaceId: string, ticketIds: readonly string[], reason: TicketDeleteReason) {
    return this.api.post(
      endpoint('bulkDeleteTickets', { workspaceId }),
      { ticketIds, reason },
      bulkDeleteTicketsResponseSchema,
    );
  }

  list(workspaceId: string, cursor?: string) {
    return this.api.get(endpoint('listTicketTrash', { workspaceId }), ticketTrashResponseSchema, {
      params: { limit: '25', ...(cursor ? { cursor } : {}) },
    });
  }

  restore(workspaceId: string, ticketId: string) {
    return this.api.post(endpoint('restoreTicket', { workspaceId, ticketId }), {}, ticketSchema);
  }

  purge(workspaceId: string, ticketId: string, confirmNumber: number): Observable<void> {
    return this.api.send('delete', endpoint('purgeTicket', { workspaceId, ticketId }), {
      confirmNumber,
    });
  }
}
