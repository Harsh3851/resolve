import { createHash } from 'node:crypto';
import type { WebhookEventType } from '@resolve/shared';
import type { EventDoc } from '../../infra/mongo/outbox.js';

/** A webhook event derived from one committed outbox event. */
export interface WebhookEvent {
  /** Stable id (`X-Resolve-Event-Id`): the same event always gets the same id. */
  id: string;
  type: WebhookEventType;
  createdAt: Date;
  data: Record<string, unknown>;
}

const idFor = (event: EventDoc, type: WebhookEventType): string =>
  `evt_${createHash('sha256')
    .update(`${String(event._id)}:${type}`)
    .digest('hex')
    .slice(0, 32)}`;

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};

/**
 * Maps an outbox event to the webhook events it produces (ARCHITECTURE 7.2). Internal notes and
 * intermediate draft states produce none.
 */
export function webhookEventsFor(event: EventDoc): WebhookEvent[] {
  const data = asRecord(event.data);
  const make = (type: WebhookEventType, d: Record<string, unknown> = data): WebhookEvent => ({
    id: idFor(event, type),
    type,
    createdAt: event.createdAt,
    data: d,
  });
  switch (event.type) {
    case 'ticket.created':
      return [make('ticket.created')];
    case 'ticket.updated': {
      const out = [make('ticket.updated')];
      const changes = Array.isArray(data['changes']) ? (data['changes'] as unknown[]) : [];
      const ticket = asRecord(data['ticket']);
      if (changes.includes('status') && ticket['status'] === 'resolved') {
        out.push(make('ticket.resolved', { ticket }));
      }
      return out;
    }
    case 'ticket.deleted':
      // Ids, number, reason and time only: an erasure never echoes ticket content.
      return [make('ticket.deleted')];
    case 'ticket.restored':
      // The ticket as it is again (same id), so a receiver that deleted its copy can recover.
      return [make('ticket.restored')];
    case 'message.created': {
      const direction = asRecord(data['message'])['direction'];
      if (direction === 'out') return [make('ticket.replied')];
      if (direction === 'in') return [make('message.received')];
      return [];
    }
    case 'sla.breached':
      return [make('sla.breached')];
    case 'ai.draft.changed':
      return data['status'] === 'sent' ? [make('draft.approved')] : [];
    case 'csat.received':
      return [make('csat.received')];
    default:
      return [];
  }
}
