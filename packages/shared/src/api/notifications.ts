import * as z from 'zod';
import { isoDateTimeSchema, ulidSchema } from '../common/primitives.js';
import { workspaceParamsSchema } from '../workspaces/workspaces.schemas.js';
import { AI_HANDOVER_REASON_LABELS, aiHandoverReasonSchema } from './ai-chat.js';
import type { ApiContract } from './contracts.js';
import { objectIdSchema, slaKindSchema } from './tickets.js';

/*
 * Notification centre (ADR-0024). Each member has a personal feed of things that need a person:
 * a new ticket, a customer reply, an AI handover, a ticket assigned to them, an SLA breach. The
 * API writes the feed off the request path (an outbox job per committed event) and delivers new
 * items live on the workspace event stream, filtered to their recipient. Items hold short
 * snippets only (never message bodies), expire after 30 days and are capped per member.
 */

export const NOTIFICATION_TYPES = [
  'ticket_created',
  'customer_reply',
  'ai_handover',
  'ticket_assigned',
  'sla_breached',
] as const;
export const notificationTypeSchema = z.enum(NOTIFICATION_TYPES);
export type NotificationType = z.infer<typeof notificationTypeSchema>;

/** Days a notification is kept (TTL index on createdAt). */
export const NOTIFICATION_RETENTION_DAYS = 30;
/** Newest notifications kept per member and workspace; older ones are trimmed. */
export const NOTIFICATION_CAP_PER_USER = 200;
/** Stored lengths (characters): short labels, never full message bodies. */
export const NOTIFICATION_LIMITS = { subject: 120, snippet: 160, actorLabel: 80 } as const;

export const notificationSchema = z.object({
  id: objectIdSchema,
  type: notificationTypeSchema,
  ticketId: objectIdSchema,
  /** The ticket's per-workspace number (#42). */
  ticketNumber: z.number().int().positive(),
  subject: z.string().max(NOTIFICATION_LIMITS.subject),
  /** Start of the customer's message (new ticket, reply); empty for the other types. */
  snippet: z.string().max(NOTIFICATION_LIMITS.snippet),
  /**
   * Who caused it: the customer's name or address ("Website visitor" for anonymous widget
   * visitors) for tickets, replies and handovers; the member who assigned the ticket.
   */
  actorLabel: z.string().max(NOTIFICATION_LIMITS.actorLabel),
  /** `sla_breached` only: which deadline passed. */
  slaKind: slaKindSchema.nullable(),
  /** `ai_handover` only: why the AI assistant handed the chat over. */
  handoverReason: aiHandoverReasonSchema.nullable(),
  createdAt: isoDateTimeSchema,
  readAt: isoDateTimeSchema.nullable(),
});
export type Notification = z.infer<typeof notificationSchema>;

/** One line a person reads first, e.g. "New ticket #12 from Website visitor". */
export function notificationTitle(
  n: Pick<Notification, 'type' | 'ticketNumber' | 'actorLabel'>,
): string {
  const ref = `#${String(n.ticketNumber)}`;
  switch (n.type) {
    case 'ticket_created':
      return `New ticket ${ref} from ${n.actorLabel}`;
    case 'customer_reply':
      return `New reply on ${ref} from ${n.actorLabel}`;
    case 'ai_handover':
      return `Chat ${ref} handed over by AI`;
    case 'ticket_assigned':
      return `${n.actorLabel} assigned ${ref} to you`;
    case 'sla_breached':
      return `SLA breached on ${ref}`;
  }
}

/** Second line: the snippet, or what the type adds (handover reason, overdue deadline). */
export function notificationDetail(
  n: Pick<Notification, 'type' | 'snippet' | 'subject' | 'slaKind' | 'handoverReason'>,
): string {
  if (n.snippet) return n.snippet;
  if (n.type === 'ai_handover' && n.handoverReason) {
    return AI_HANDOVER_REASON_LABELS[n.handoverReason];
  }
  if (n.type === 'sla_breached' && n.slaKind) {
    return n.slaKind === 'first_response' ? 'First response is overdue' : 'Resolution is overdue';
  }
  return n.subject;
}

// ------------------------------------------------------------------ requests and responses

export const notificationListQuerySchema = z.object({
  /** Keyset cursor: the previous page's `nextBefore` (notifications older than this id). */
  before: objectIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;

export const notificationListResponseSchema = z.object({
  /** Newest first. */
  notifications: z.array(notificationSchema),
  /** Unread notifications of the caller in this workspace (all pages). */
  unreadCount: z.number().int().nonnegative(),
  nextBefore: objectIdSchema.nullable(),
});
export type NotificationListResponse = z.infer<typeof notificationListResponseSchema>;

export const notificationParamsSchema = z.object({
  workspaceId: ulidSchema,
  notificationId: objectIdSchema,
});
export const notificationTicketParamsSchema = z.object({
  workspaceId: ulidSchema,
  ticketId: objectIdSchema,
});

export const markNotificationReadResponseSchema = z.object({
  notification: notificationSchema,
  unreadCount: z.number().int().nonnegative(),
});
export type MarkNotificationReadResponse = z.infer<typeof markNotificationReadResponseSchema>;

export const markNotificationsReadResponseSchema = z.object({
  /** Notifications this call marked read (0 when they already were). */
  updated: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
});
export type MarkNotificationsReadResponse = z.infer<typeof markNotificationsReadResponseSchema>;

// ------------------------------------------------------------------ realtime payloads

/** `notification.created` as a member receives it: only ever their own notification. */
export const notificationCreatedEventSchema = z.object({ notification: notificationSchema });

/**
 * `notification.read`: the member marked notifications read (on any device), so every open tab
 * updates its bell. `one` names `id`, `ticket` names `ticketId`, `all` names neither.
 */
export const notificationReadEventSchema = z.object({
  scope: z.enum(['one', 'ticket', 'all']),
  id: objectIdSchema.nullable(),
  ticketId: objectIdSchema.nullable(),
  unreadCount: z.number().int().nonnegative(),
});
export type NotificationReadEvent = z.infer<typeof notificationReadEventSchema>;

// ------------------------------------------------------------------ contracts

function contract<const C extends ApiContract>(c: C): C {
  return c;
}

const WS = '/api/v1/workspaces/:workspaceId';

export const NOTIFICATION_CONTRACTS = {
  listNotifications: contract({
    operationId: 'listNotifications',
    method: 'get',
    path: `${WS}/notifications`,
    summary:
      "The caller's notifications in this workspace, newest first, paged by `before`, with the unread count. Members only (API keys have no notifications).",
    tag: 'notifications',
    auth: 'bearer',
    permission: 'tickets.read',
    params: workspaceParamsSchema,
    query: notificationListQuerySchema,
    responses: { 200: notificationListResponseSchema },
  }),
  markNotificationRead: contract({
    operationId: 'markNotificationRead',
    method: 'post',
    path: `${WS}/notifications/:notificationId/read`,
    summary:
      "Mark one of the caller's notifications read (idempotent). 404 for another member's notification. Emits `notification.read` to the caller's other tabs.",
    tag: 'notifications',
    auth: 'bearer',
    permission: 'tickets.read',
    params: notificationParamsSchema,
    responses: { 200: markNotificationReadResponseSchema },
    errors: [404],
  }),
  markAllNotificationsRead: contract({
    operationId: 'markAllNotificationsRead',
    method: 'post',
    path: `${WS}/notifications/read-all`,
    summary:
      "Mark all of the caller's notifications in this workspace read. Emits `notification.read` when something changed.",
    tag: 'notifications',
    auth: 'bearer',
    permission: 'tickets.read',
    params: workspaceParamsSchema,
    responses: { 200: markNotificationsReadResponseSchema },
  }),
  markTicketNotificationsRead: contract({
    operationId: 'markTicketNotificationsRead',
    method: 'post',
    path: `${WS}/notifications/tickets/:ticketId/read`,
    summary:
      "Mark the caller's notifications about one ticket read (the dashboard calls it when the ticket is opened). Emits `notification.read` when something changed.",
    tag: 'notifications',
    auth: 'bearer',
    permission: 'tickets.read',
    params: notificationTicketParamsSchema,
    responses: { 200: markNotificationsReadResponseSchema },
  }),
} as const;
