import { describe, expect, it } from 'vitest';
import {
  CONTRACTS,
  NOTIFICATION_CONTRACTS,
  NOTIFICATION_LIMITS,
  SSE_EVENT_DATA,
  SSE_EVENT_PERMISSIONS,
  SSE_EVENT_TYPES,
  SSE_RECIPIENT_EVENT_TYPES,
  buildOpenApiDocument,
  notificationDetail,
  notificationListQuerySchema,
  notificationReadEventSchema,
  notificationSchema,
  notificationTitle,
  type Notification,
} from '../src/index.js';

const base: Notification = {
  id: '6748a1f2c3d4e5f6a7b8c9d0',
  type: 'ticket_created',
  ticketId: '6748a1f2c3d4e5f6a7b8c9d1',
  ticketNumber: 12,
  subject: 'Refund for order 1042',
  snippet: 'Hi, I was charged twice',
  actorLabel: 'Website visitor',
  slaKind: null,
  handoverReason: null,
  createdAt: '2026-12-03T10:00:00.000Z',
  readAt: null,
};

describe('notification titles and details', () => {
  it('names each type in plain words', () => {
    expect(notificationTitle(base)).toBe('New ticket #12 from Website visitor');
    expect(notificationTitle({ ...base, type: 'customer_reply', actorLabel: 'Ann' })).toBe(
      'New reply on #12 from Ann',
    );
    expect(notificationTitle({ ...base, type: 'ai_handover' })).toBe('Chat #12 handed over by AI');
    expect(notificationTitle({ ...base, type: 'ticket_assigned', actorLabel: 'Priya' })).toBe(
      'Priya assigned #12 to you',
    );
    expect(notificationTitle({ ...base, type: 'sla_breached' })).toBe('SLA breached on #12');
  });

  it('falls back from the snippet to the reason, the deadline, then the subject', () => {
    expect(notificationDetail(base)).toBe('Hi, I was charged twice');
    expect(
      notificationDetail({
        ...base,
        type: 'ai_handover',
        snippet: '',
        handoverReason: 'customer_requested',
      }),
    ).toBe('Customer asked for a person');
    expect(
      notificationDetail({ ...base, type: 'sla_breached', snippet: '', slaKind: 'resolution' }),
    ).toBe('Resolution is overdue');
    expect(
      notificationDetail({ ...base, type: 'sla_breached', snippet: '', slaKind: 'first_response' }),
    ).toBe('First response is overdue');
    expect(notificationDetail({ ...base, type: 'ticket_assigned', snippet: '' })).toBe(
      'Refund for order 1042',
    );
  });
});

describe('notification schemas', () => {
  it('accepts a valid notification and rejects long snippets, bad ids and unknown types', () => {
    expect(notificationSchema.parse(base)).toEqual(base);
    const long = 'x'.repeat(NOTIFICATION_LIMITS.snippet + 1);
    expect(notificationSchema.safeParse({ ...base, snippet: long }).success).toBe(false);
    expect(notificationSchema.safeParse({ ...base, id: 'nope' }).success).toBe(false);
    expect(notificationSchema.safeParse({ ...base, type: 'mention' }).success).toBe(false);
    expect(notificationSchema.safeParse({ ...base, ticketNumber: 0 }).success).toBe(false);
  });

  it('pages with a bounded limit and an ObjectId cursor', () => {
    expect(notificationListQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(notificationListQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
    expect(notificationListQuerySchema.safeParse({ before: '{"$gt":""}' }).success).toBe(false);
  });

  it('read receipts carry a scope and a non-negative count', () => {
    expect(
      notificationReadEventSchema.safeParse({
        scope: 'one',
        id: base.id,
        ticketId: null,
        unreadCount: 2,
      }).success,
    ).toBe(true);
    expect(
      notificationReadEventSchema.safeParse({
        scope: 'some',
        id: null,
        ticketId: null,
        unreadCount: 0,
      }).success,
    ).toBe(false);
    expect(
      notificationReadEventSchema.safeParse({
        scope: 'all',
        id: null,
        ticketId: null,
        unreadCount: -1,
      }).success,
    ).toBe(false);
  });
});

describe('notification contracts and events', () => {
  it('are member-only routes needing tickets.read, merged into CONTRACTS and the OpenAPI document', () => {
    const doc = buildOpenApiDocument('test') as { paths: Record<string, Record<string, unknown>> };
    for (const [name, c] of Object.entries(NOTIFICATION_CONTRACTS)) {
      expect(CONTRACTS[name as keyof typeof CONTRACTS]).toBe(c);
      expect(c.auth).toBe('bearer');
      expect(c.permission).toBe('tickets.read');
      const path = c.path.replace(/:(\w+)/g, '{$1}');
      expect(doc.paths[path]?.[c.method], name).toBeDefined();
    }
  });

  it('recipient-scoped events are known event types with payload schemas', () => {
    expect(SSE_RECIPIENT_EVENT_TYPES.size).toBe(2);
    for (const type of SSE_RECIPIENT_EVENT_TYPES) {
      expect(SSE_EVENT_TYPES).toContain(type);
      expect(SSE_EVENT_PERMISSIONS[type]).toBe('tickets.read');
      expect(SSE_EVENT_DATA[type]).toBeDefined();
    }
    expect(SSE_EVENT_DATA['notification.created'].safeParse({ notification: base }).success).toBe(
      true,
    );
    // The client-side shape never carries a recipient list.
    expect(
      Object.keys(
        SSE_EVENT_DATA['notification.created'].parse({ notification: base, recipients: [] }),
      ),
    ).toEqual(['notification']);
  });
});
