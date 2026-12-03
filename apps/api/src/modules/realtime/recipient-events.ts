import type { Notification, NotificationReadEvent, SseEventType } from '@resolve/shared';

/*
 * Events addressed to single members (ADR-0024, `SSE_RECIPIENT_EVENT_TYPES`). They travel in the
 * workspace's ordinary event log, so they share its seq, replay and retention, but the stored
 * payload names its recipients and each subscriber receives only its own part. A member who is
 * not a recipient never sees the frame at all (its seq is still consumed, like a frame filtered
 * out by permission). The top-level `ticketId` lets a ticket purge remove these events too.
 */

/** Recipients one `notification.created` event may carry (keeps it far below 16 KB). */
export const RECIPIENTS_PER_EVENT = 100;

/** Stored form of `notification.created`: the shared part plus each recipient's own id. */
export interface StoredNotificationCreated {
  ticketId: string;
  notification: Omit<Notification, 'id' | 'readAt'>;
  recipients: { userId: string; id: string }[];
}

/** Stored form of `notification.read`: one member's change. */
export interface StoredNotificationRead extends NotificationReadEvent {
  userId: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/**
 * The payload `userId` may receive for a recipient-scoped event, or null when the event is not
 * addressed to them (or is malformed, which is never delivered to anyone).
 */
export function projectForRecipient(type: SseEventType, data: unknown, userId: string): unknown {
  if (!isRecord(data)) return null;
  switch (type) {
    case 'notification.created': {
      const { recipients, notification } = data as Partial<StoredNotificationCreated>;
      if (!Array.isArray(recipients) || !isRecord(notification)) return null;
      const own = recipients.find((r) => isRecord(r) && r.userId === userId);
      if (!own || typeof own.id !== 'string') return null;
      return { notification: { ...notification, id: own.id, readAt: null } };
    }
    case 'notification.read': {
      const d = data as Partial<StoredNotificationRead>;
      if (d.userId !== userId) return null;
      return {
        scope: d.scope,
        id: d.id ?? null,
        ticketId: d.ticketId ?? null,
        unreadCount: d.unreadCount,
      };
    }
    default:
      return null;
  }
}
