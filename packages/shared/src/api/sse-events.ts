import * as z from 'zod';
import type { Permission } from '../auth/rbac.js';
import { isoDateTimeSchema, ulidSchema } from '../common/primitives.js';
import { kbIndexStateSchema } from '../kb/kb.schemas.js';
import { aiActionEventSchema, aiDraftEventSchema, aiTriageEventSchema } from './ai.js';
import { aiHandoverReasonSchema } from './ai-chat.js';
import { notificationCreatedEventSchema, notificationReadEventSchema } from './notifications.js';
import {
  messageDeliverySchema,
  messageSummarySchema,
  objectIdSchema,
  slaKindSchema,
  ticketDeleteReasonSchema,
  ticketPrioritySchema,
  ticketSchema,
} from './tickets.js';

/*
 * Realtime events (ADR-0008). Each SSE frame is
 *   id: <per-workspace seq>\nevent: <type>\ndata: <JSON SseEventEnvelope>\n\n
 * Control frames: `ready` (id = current head seq, sent on every connect so a client always has a
 * Last-Event-ID to resume from) and `reset` (the requested history is gone; refetch lists).
 */

export const SSE_EVENT_TYPES = [
  'ticket.created',
  'ticket.updated',
  'ticket.merged',
  'ticket.deleted',
  'ticket.restored',
  'message.created',
  'message.updated',
  'sla.breached',
  'sla_policy.changed',
  'channel.changed',
  'kb.document.changed',
  'ai.triage.completed',
  'ai.draft.changed',
  'ai.action.changed',
  'ai.chat.handover',
  'conversation.typing',
  'csat.received',
  'member.updated',
  'notification.created',
  'notification.read',
] as const;
export const sseEventTypeSchema = z.enum(SSE_EVENT_TYPES);
export type SseEventType = z.infer<typeof sseEventTypeSchema>;

/** Permission a member needs to receive each event type (per-event filter on the stream). */
export const SSE_EVENT_PERMISSIONS: Readonly<Record<SseEventType, Permission>> = {
  'ticket.created': 'tickets.read',
  'ticket.updated': 'tickets.read',
  'ticket.merged': 'tickets.read',
  'ticket.deleted': 'tickets.read',
  'ticket.restored': 'tickets.read',
  'message.created': 'tickets.read',
  'message.updated': 'tickets.read',
  'sla.breached': 'tickets.read',
  'sla_policy.changed': 'workspace.read',
  'channel.changed': 'channels.manage',
  'kb.document.changed': 'kb.read',
  'ai.triage.completed': 'tickets.read',
  'ai.draft.changed': 'drafts.read',
  'ai.action.changed': 'drafts.read',
  'ai.chat.handover': 'tickets.read',
  'conversation.typing': 'tickets.read',
  'csat.received': 'tickets.read',
  'member.updated': 'members.read',
  'notification.created': 'tickets.read',
  'notification.read': 'tickets.read',
};

/**
 * Events addressed to one member (ADR-0024). `notification.created` is stored in the event log
 * naming its recipients; the stream sends each subscriber only its own part and skips the event
 * for everyone else, on live delivery and on replay alike. `notification.read` never enters the
 * log: it goes to the member's own open streams as an off-log frame (seq 0). Other members never
 * learn that either event exists.
 */
export const SSE_RECIPIENT_EVENT_TYPES: ReadonlySet<SseEventType> = new Set<SseEventType>([
  'notification.created',
  'notification.read',
]);

export const SSE_EVENT_DATA = {
  'ticket.created': z.object({ ticket: ticketSchema }),
  /** `changes` names the fields that changed (status, priority, assigneeId, tags, ...). */
  'ticket.updated': z.object({ ticket: ticketSchema, changes: z.array(z.string()) }),
  'ticket.merged': z.object({ targetId: objectIdSchema, sourceIds: z.array(objectIdSchema) }),
  /** Moved to the trash: lists drop it. Ids and labels only (an erasure must not echo content). */
  'ticket.deleted': z.object({
    ticketId: objectIdSchema,
    number: z.number().int(),
    reason: ticketDeleteReasonSchema,
    deletedAt: isoDateTimeSchema,
  }),
  /** Back from the trash: lists insert it again where their filters match. */
  'ticket.restored': z.object({ ticket: ticketSchema }),
  /** Compact summary only; fetch the ticket for the message body (review H3). */
  'message.created': z.object({ ticketId: objectIdSchema, message: messageSummarySchema }),
  'message.updated': z.object({
    ticketId: objectIdSchema,
    messageId: objectIdSchema,
    delivery: messageDeliverySchema,
  }),
  'sla.breached': z.object({
    ticketId: objectIdSchema,
    number: z.number().int(),
    kind: slaKindSchema,
    dueAt: isoDateTimeSchema,
  }),
  'sla_policy.changed': z.object({ priority: ticketPrioritySchema }),
  'channel.changed': z.object({
    channelId: z.string(),
    action: z.enum(['created', 'rotated', 'deleted']),
  }),
  /** Knowledge base document lifecycle and indexing state (Phase 4). */
  'kb.document.changed': z.object({
    documentId: z.string(),
    action: z.enum([
      'created',
      'updated',
      'deleted',
      'published',
      'unpublished',
      'index_queued',
      'index_started',
      'indexed',
      'index_failed',
    ]),
    version: z.number().int().nullable(),
    indexState: kbIndexStateSchema.nullable(),
  }),
  /** AI triage finished for a ticket (Phase 5); the ticket itself arrives as `ticket.updated`. */
  'ai.triage.completed': aiTriageEventSchema,
  /** A draft was proposed, approved, sent or discarded (Phase 5). */
  'ai.draft.changed': aiDraftEventSchema,
  /** A tool action was proposed, decided or executed (Phase 5). */
  'ai.action.changed': aiActionEventSchema,
  /**
   * The AI assistant handed an AI-first widget chat to the team (ADR-0019); the ticket itself
   * arrives as `ticket.updated` (changes include `aiChat`).
   */
  'ai.chat.handover': z.object({
    ticketId: objectIdSchema,
    number: z.number().int(),
    reason: aiHandoverReasonSchema,
    at: isoDateTimeSchema,
  }),
  /** Someone is typing in a widget conversation (Phase 7); ephemeral, throttled to 1 per 3 s. */
  'conversation.typing': z.object({
    ticketId: objectIdSchema,
    author: z.enum(['visitor', 'agent', 'ai']),
    userId: z.string().nullable(),
  }),
  /** A customer rated a resolved ticket through the CSAT link (Phase 6). */
  'csat.received': z.object({
    ticketId: objectIdSchema,
    number: z.number().int(),
    rating: z.number().int().min(1).max(5),
    hasComment: z.boolean(),
  }),
  /** A member changed their display name (Settings > Account); lists rename them in place. */
  'member.updated': z.object({ userId: ulidSchema, displayName: z.string() }),
  /** A new item in the receiving member's notification feed (only ever their own). */
  'notification.created': notificationCreatedEventSchema,
  /** The receiving member marked notifications read, possibly on another device. */
  'notification.read': notificationReadEventSchema,
} as const satisfies Record<SseEventType, z.ZodType>;

export type SseEventData<T extends SseEventType> = z.infer<(typeof SSE_EVENT_DATA)[T]>;

export const sseActorSchema = z.object({
  type: z.enum(['user', 'api_key', 'system']),
  id: z.string().nullable(),
});
export type SseActor = z.infer<typeof sseActorSchema>;

/**
 * JSON carried in the `data:` line of every domain event. `seq` 0 marks an off-log frame
 * (ADR-0024: a member's own read receipts): it has no `id:` line, is never replayed, and the
 * client reconciles its feed on reconnect instead.
 */
export const sseEventEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative(),
  type: sseEventTypeSchema,
  data: z.unknown(),
  actor: sseActorSchema,
  createdAt: isoDateTimeSchema,
});
export type SseEventEnvelope = z.infer<typeof sseEventEnvelopeSchema>;

/** `ready` control frame data: the head seq when the stream (re)opened. */
export const sseReadySchema = z.object({ headSeq: z.number().int().nonnegative() });

/** `reset` control frame data: replay is impossible; refetch and continue from `headSeq`. */
export const sseResetSchema = z.object({
  /** `replay_limit`: more history than one reconnect may replay (events or bytes). */
  reason: z.enum(['retention', 'ahead_of_head', 'replay_limit']),
  headSeq: z.number().int().nonnegative(),
});
