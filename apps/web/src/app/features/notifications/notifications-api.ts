import { Injectable, inject } from '@angular/core';
import {
  markNotificationReadResponseSchema,
  markNotificationsReadResponseSchema,
  notificationListResponseSchema,
} from '@resolve/shared';
import { ApiClient } from '../../core/api/api-client';
import { endpoint } from '../../core/identity/endpoints';

/** Typed calls for the notification feed contracts (ADR-0024). */
@Injectable({ providedIn: 'root' })
export class NotificationsApi {
  private readonly api = inject(ApiClient);

  /** Newest first; `before` is the `nextBefore` cursor of the previous page. */
  list(workspaceId: string, options: { before?: string; limit?: number } = {}) {
    const params: Record<string, string> = {};
    if (options.before) params['before'] = options.before;
    if (options.limit !== undefined) params['limit'] = String(options.limit);
    return this.api.get(
      endpoint('listNotifications', { workspaceId }),
      notificationListResponseSchema,
      { params },
    );
  }

  markRead(workspaceId: string, notificationId: string) {
    return this.api.post(
      endpoint('markNotificationRead', { workspaceId, notificationId }),
      {},
      markNotificationReadResponseSchema,
    );
  }

  markAllRead(workspaceId: string) {
    return this.api.post(
      endpoint('markAllNotificationsRead', { workspaceId }),
      {},
      markNotificationsReadResponseSchema,
    );
  }

  markTicketRead(workspaceId: string, ticketId: string) {
    return this.api.post(
      endpoint('markTicketNotificationsRead', { workspaceId, ticketId }),
      {},
      markNotificationsReadResponseSchema,
    );
  }
}
