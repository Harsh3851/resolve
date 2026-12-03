import * as z from 'zod';
import { emailSchema, isoDateTimeSchema, labelSchema, ulidSchema } from '../common/primitives.js';
import { aiChatSummarySchema, messageAiChatSchema, TICKET_AI_FILTERS } from './ai-chat.js';

/*
 * Phase 3 ticketing contracts: tickets, messages, SLA policies and email channels.
 * Tickets and messages live in MongoDB, so their ids are 24-hex ObjectIds; everything
 * that crosses into MySQL (workspace, user, channel ids) stays a ULID (ADR-0005).
 */

/** MongoDB ObjectId as serialised by the API (24 lower-case hex characters). */
export const objectIdSchema = z
  .string()
  .regex(/^[a-f0-9]{24}$/, 'must be a 24-character hex id')
  .meta({ example: '6748a1f2c3d4e5f6a7b8c9d0' });

export const TICKET_STATUSES = ['open', 'pending', 'resolved', 'closed'] as const;
export const ticketStatusSchema = z.enum(TICKET_STATUSES);
export type TicketStatus = z.infer<typeof ticketStatusSchema>;

export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const ticketPrioritySchema = z.enum(TICKET_PRIORITIES);
export type TicketPriority = z.infer<typeof ticketPrioritySchema>;

export const TICKET_CHANNELS = ['email', 'widget', 'api'] as const;
export const ticketChannelSchema = z.enum(TICKET_CHANNELS);
export type TicketChannel = z.infer<typeof ticketChannelSchema>;

export const MESSAGE_DIRECTIONS = ['in', 'out', 'internal'] as const;
export const messageDirectionSchema = z.enum(MESSAGE_DIRECTIONS);
export type MessageDirection = z.infer<typeof messageDirectionSchema>;

export const MESSAGE_AUTHOR_TYPES = ['customer', 'agent', 'ai', 'system'] as const;
export const messageAuthorTypeSchema = z.enum(MESSAGE_AUTHOR_TYPES);

export const DELIVERY_STATUSES = ['queued', 'sent', 'failed'] as const;
export const deliveryStatusSchema = z.enum(DELIVERY_STATUSES);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

/** Tag: trimmed, lower-cased, 1-40 of letters, digits, space, `-`, `_`, `:`. */
export const tagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} _:-]{0,39}$/u, 'use 1-40 letters, digits, spaces, - _ :');

const tagListSchema = z
  .array(tagSchema)
  .max(20)
  .transform((tags) => [...new Set(tags)]);

/** Free text written by an agent or customer (plain text; HTML is sanitised server-side). */
export const messageTextSchema = z
  .string()
  .max(50_000)
  .refine((v) => v.trim().length > 0, 'must not be empty');

export const SLA_KINDS = ['first_response', 'resolution'] as const;
export const slaKindSchema = z.enum(SLA_KINDS);
export type SlaKind = z.infer<typeof slaKindSchema>;

export const ticketSlaSchema = z.object({
  firstResponseDueAt: isoDateTimeSchema.nullable(),
  resolutionDueAt: isoDateTimeSchema.nullable(),
  firstResponseBreachedAt: isoDateTimeSchema.nullable(),
  resolutionBreachedAt: isoDateTimeSchema.nullable(),
  /** Earliest pending (unmet, unbreached) deadline; null when no timer runs. */
  nextDueAt: isoDateTimeSchema.nullable(),
  breached: z.boolean(),
});
export type TicketSla = z.infer<typeof ticketSlaSchema>;

export const customerRefSchema = z.object({
  id: objectIdSchema,
  email: z.string(),
  name: z.string().nullable(),
});
export type CustomerRef = z.infer<typeof customerRefSchema>;

export const ticketSchema = z.object({
  id: objectIdSchema,
  /** Per-workspace sequence number shown to people (#42). */
  number: z.number().int().positive(),
  subject: z.string(),
  status: ticketStatusSchema,
  priority: ticketPrioritySchema,
  category: z.string().nullable(),
  /** Filled by AI triage (Phase 5); -1 (negative) to 1 (positive). */
  sentiment: z.number().min(-1).max(1).nullable(),
  aiStatus: z.string().nullable(),
  channel: ticketChannelSchema,
  customer: customerRefSchema,
  assigneeId: ulidSchema.nullable(),
  tags: z.array(z.string()),
  sla: ticketSlaSchema,
  /**
   * When the SLA clock started: creation, or the AI handover for AI-first widget chats (no SLA
   * runs while the AI answers). Null only while the AI still has the conversation.
   */
  slaStartedAt: isoDateTimeSchema.nullable(),
  /** AI-first widget chat state (ADR-0019); null for every other conversation. */
  aiChat: aiChatSummarySchema.nullable(),
  /** First human (or approved) reply; AI-assistant and system messages never set it. */
  firstResponseAt: isoDateTimeSchema.nullable(),
  resolvedAt: isoDateTimeSchema.nullable(),
  closedAt: isoDateTimeSchema.nullable(),
  lastMessageAt: isoDateTimeSchema,
  counts: z.object({
    inbound: z.number().int(),
    outbound: z.number().int(),
    notes: z.number().int(),
    /** Answers the AI assistant sent automatically (not counted in `outbound`). */
    ai: z.number().int(),
  }),
  /** Opened by inbound mail whose sender failed SPF/DKIM/DMARC; it never joined another thread. */
  unverifiedSender: z.boolean(),
  /**
   * Merge cue (re-review RL2): this ticket's first mail referenced an existing conversation but
   * was not threaded onto it (unverified sender or a different address). The UI shows "possible
   * continuation of #N" with a one-click merge into this ticket id.
   */
  possibleDuplicateOfId: objectIdSchema.nullable(),
  /** Set when this ticket was merged into another (it is then closed). */
  mergedIntoId: objectIdSchema.nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Ticket = z.infer<typeof ticketSchema>;

/** Attachment content limits (ADR-0022): small files of four types, verified by their bytes. */
export const ATTACHMENT_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  maxPerMessage: 5,
  types: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
} as const;
export type AttachmentContentType = (typeof ATTACHMENT_LIMITS.types)[number];

/** File name extensions that match each stored type (the first is used when one is missing). */
const ATTACHMENT_EXTENSIONS: Readonly<Record<AttachmentContentType, readonly string[]>> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
  'application/pdf': ['pdf'],
};

/**
 * A file name as stored and shown: the base name only (no folders), NFC, without control
 * characters (`\p{Cc}`) or invisible format characters (`\p{Cf}`: bidi overrides such as U+202E
 * that make `invoice\u202Efdp.exe` display as `invoiceexe.pdf`, zero-width characters), at most
 * 255 characters; `fallback` when nothing is left.
 */
export function safeFileName(raw: string, fallback = 'attachment'): string {
  const base = (raw.split(/[\\/]/).pop() ?? '')
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  return base.slice(0, 255) || fallback;
}

/**
 * The name a stored file is saved under: its extension always matches its verified type (from
 * the bytes), so `receipt.html` holding a PNG downloads as `receipt.png` and can never be opened
 * as a page. A name that already has a matching extension is kept.
 */
export function attachmentFileName(name: string, type: AttachmentContentType): string {
  const clean = safeFileName(name);
  const allowed = ATTACHMENT_EXTENSIONS[type];
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
  if (allowed.includes(ext)) return clean;
  const stem = (dot > 0 ? clean.slice(0, dot) : clean).replace(/\.+$/, '') || 'attachment';
  return `${stem.slice(0, 250)}.${allowed[0] ?? 'bin'}`;
}

/** True when `type` is one of the stored attachment types. */
export const isAttachmentContentType = (type: string): type is AttachmentContentType =>
  (ATTACHMENT_LIMITS.types as readonly string[]).includes(type);

/**
 * Why a file was kept as metadata only: not one of the allowed types (by its bytes), over the
 * size limit, over the per-message count, over the workspace or owner storage quota, or not
 * stored for another reason (content missing, the live demo, a mail released from quarantine).
 */
export const ATTACHMENT_NOTES = [
  'unsupported_type',
  'too_large',
  'too_many',
  'quota_exceeded',
  'not_stored',
] as const;
export const attachmentNoteSchema = z.enum(ATTACHMENT_NOTES);
export type AttachmentNote = z.infer<typeof attachmentNoteSchema>;

export const attachmentSchema = z.object({
  /** Download id when the content is stored, else null (metadata only). */
  id: objectIdSchema.nullable(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  /** The verified type when stored; the sender's declared type otherwise. */
  contentType: z.string(),
  /** Hex SHA-256 of the content (null when the transport gave no content). */
  sha256: z.string().nullable(),
  /** Why the content was not stored (null when stored, or for mail from before content storage). */
  note: attachmentNoteSchema.nullable(),
  /** A stored raster image: may be previewed (fetched with the token, shown via a blob: URL). */
  previewable: z.boolean(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

export const messageEmailSchema = z.object({
  messageId: z.string(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  from: z.string().nullable(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string().nullable(),
  /** Inbound mail: the sender passed SPF/DKIM/DMARC per our receiving server; null for outbound. */
  senderVerified: z.boolean().nullable(),
});

export const messageDeliverySchema = z.object({
  status: deliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  sentAt: isoDateTimeSchema.nullable(),
});
export type MessageDelivery = z.infer<typeof messageDeliverySchema>;

export const messageSchema = z.object({
  id: objectIdSchema,
  ticketId: objectIdSchema,
  direction: messageDirectionSchema,
  authorType: messageAuthorTypeSchema,
  /** Member id (agent), API key id, or customer id, depending on authorType. */
  authorId: z.string().nullable(),
  text: z.string(),
  /** Allowlist-sanitised HTML of inbound mail or agent replies; null for plain text. */
  html: z.string().nullable(),
  email: messageEmailSchema.nullable(),
  attachments: z.array(attachmentSchema),
  /** Attachments dropped because the message exceeded the size cap. */
  attachmentsOmitted: z.number().int().nonnegative(),
  /** Outbound mail delivery state; null for inbound messages and notes. */
  delivery: messageDeliverySchema.nullable(),
  /**
   * AI-first widget chat (ADR-0019): `kind: 'answer'` is an AI answer sent automatically (show
   * the AI chip and "AI assistant (sent automatically)"); other kinds are fixed system lines.
   * Null for every other message.
   */
  chat: messageAiChatSchema.nullable(),
  createdAt: isoDateTimeSchema,
});
export type Message = z.infer<typeof messageSchema>;

/**
 * Compact message carried by realtime events (review H3): ids, a short text preview and delivery
 * state, never the full text or HTML. Clients fetch the thread for the content.
 */
export const messageSummarySchema = z.object({
  id: objectIdSchema,
  ticketId: objectIdSchema,
  direction: messageDirectionSchema,
  authorType: messageAuthorTypeSchema,
  authorId: z.string().nullable(),
  /** First characters of the text (at most 280). */
  preview: z.string(),
  attachmentCount: z.number().int().nonnegative(),
  delivery: messageDeliverySchema.nullable(),
  createdAt: isoDateTimeSchema,
});
export type MessageSummary = z.infer<typeof messageSummarySchema>;

// ------------------------------------------------------------------ params

export const ticketParamsSchema = z.object({ workspaceId: ulidSchema, ticketId: objectIdSchema });
export const ticketMessageParamsSchema = z.object({
  workspaceId: ulidSchema,
  ticketId: objectIdSchema,
  messageId: objectIdSchema,
});
export const attachmentParamsSchema = ticketMessageParamsSchema.extend({
  attachmentId: objectIdSchema,
});
export const attachmentDownloadQuerySchema = z.object({
  /** `inline`: a raster image for an in-app preview (still never rendered as a page). */
  disposition: z.enum(['attachment', 'inline']).default('attachment'),
});

const csvOf = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .string()
    .max(200)
    .transform((s) =>
      s
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1));

export const TICKET_SORTS = ['lastMessageAt', 'createdAt', 'slaDueAt', 'number'] as const;

export const ticketListQuerySchema = z.object({
  /** Comma-separated statuses, e.g. `open,pending`. */
  status: csvOf(TICKET_STATUSES).optional(),
  priority: csvOf(TICKET_PRIORITIES).optional(),
  /** `me` (the caller), `none` (unassigned) or a member id. */
  assignee: z.union([z.literal('me'), z.literal('none'), ulidSchema]).optional(),
  tag: tagSchema.optional(),
  channel: ticketChannelSchema.optional(),
  customerEmail: emailSchema.optional(),
  /** `#42` / `42` matches the ticket number; otherwise full-text search on subject and customer. */
  q: z.string().trim().min(1).max(200).optional(),
  breached: z.enum(['true', 'false']).optional(),
  /**
   * AI-first widget chats (csv of `active`, `handed_over`, `resolved`, `none`). Absent: every
   * ticket except those the AI is still answering (`active`), which are not actionable; chats the
   * AI resolved are filtered by status like any other ticket. `handed_over` means "needs a
   * person": handed-over chats a person already has are left out (taken over, `agent_takeover`;
   * a human first response; or an assignee).
   */
  ai: csvOf(TICKET_AI_FILTERS).optional(),
  /** `slaDueAt` lists only tickets with a running SLA timer. */
  sort: z.enum(TICKET_SORTS).default('lastMessageAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  /** Opaque cursor from the previous page's `nextCursor`. */
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,512}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type TicketListQuery = z.infer<typeof ticketListQuerySchema>;

export const ticketListResponseSchema = z.object({
  tickets: z.array(ticketSchema),
  nextCursor: z.string().nullable(),
});
export type TicketListResponse = z.infer<typeof ticketListResponseSchema>;

export const ticketDetailResponseSchema = z.object({
  ticket: ticketSchema,
  /** Thread in chronological order (at most 500 messages). */
  messages: z.array(messageSchema),
  hasMoreMessages: z.boolean(),
});
export type TicketDetailResponse = z.infer<typeof ticketDetailResponseSchema>;

export const messageResponseSchema = z.object({ message: messageSchema });

/** "Load earlier messages": a page of a thread, older than `before`, oldest first. */
export const ticketMessagesQuerySchema = z.object({
  /** Message id: return messages older than this one (omit for the newest page). */
  before: objectIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const ticketMessagesResponseSchema = z.object({
  /** Chronological (oldest first). */
  messages: z.array(messageSchema),
  /** More (older) messages exist: pass the first message's id as `before`. */
  hasMore: z.boolean(),
});
export type TicketMessagesResponse = z.infer<typeof ticketMessagesResponseSchema>;
export type MessageResponse = z.infer<typeof messageResponseSchema>;

/** Inbox nav badges: cheap counts, cached for a few seconds (Cache-Control: private). */
export const ticketCountsResponseSchema = z.object({
  /** Tickets per status (merged duplicates are closed and count as closed). */
  status: z.object({
    open: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    closed: z.number().int().nonnegative(),
  }),
  /** Open + pending tickets assigned to the caller (0 for API keys). */
  mine: z.number().int().nonnegative(),
  /** Open + pending tickets without an assignee. */
  unassigned: z.number().int().nonnegative(),
  /**
   * AI-first widget chats: `active` (the AI is answering) and open + pending AI handovers that
   * still need a person (not taken over, no human first response, no assignee).
   */
  ai: z.object({
    active: z.number().int().nonnegative(),
    handedOver: z.number().int().nonnegative(),
  }),
  /** Matching tickets per saved view the caller can see (personal + shared), by view id. */
  views: z.record(z.string(), z.number().int().nonnegative()),
  /** Server time of the snapshot (counts may be up to a few seconds old). */
  countedAt: isoDateTimeSchema,
});
export type TicketCountsResponse = z.infer<typeof ticketCountsResponseSchema>;

// ------------------------------------------------------------------ saved views

/** The list filters a view stores (the list query without paging). */
export const savedViewFiltersSchema = ticketListQuerySchema
  .omit({ cursor: true, limit: true })
  .partial({ sort: true, order: true });
export type SavedViewFilters = z.infer<typeof savedViewFiltersSchema>;

export const SAVED_VIEW_SCOPES = ['personal', 'shared'] as const;
export const savedViewScopeSchema = z.enum(SAVED_VIEW_SCOPES);

export const savedViewSchema = z.object({
  id: objectIdSchema,
  name: labelSchema(80),
  /** `personal`: only its creator sees it; `shared`: every member (managed by admins). */
  scope: savedViewScopeSchema,
  ownerId: ulidSchema,
  /** Stored as the list query string values, e.g. `{ status: 'open,pending', assignee: 'me' }`. */
  filters: z.record(z.string(), z.string()),
  position: z.number().int().nonnegative(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type SavedView = z.infer<typeof savedViewSchema>;

/** Filters as query-string values; validated against the list query on write. */
const savedViewFilterInputSchema = z
  .record(z.string().max(40), z.string().max(200))
  .refine((f) => Object.keys(f).length <= 12, 'at most 12 filters')
  .superRefine((f, ctx) => {
    const r = savedViewFiltersSchema.strict().safeParse(f);
    if (!r.success) {
      for (const issue of r.error.issues) {
        ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
      }
    }
  });

export const createSavedViewRequestSchema = z.object({
  name: labelSchema(80),
  scope: savedViewScopeSchema.default('personal'),
  filters: savedViewFilterInputSchema,
});
export type CreateSavedViewRequest = z.infer<typeof createSavedViewRequestSchema>;

export const updateSavedViewRequestSchema = z
  .object({
    name: labelSchema(80).optional(),
    filters: savedViewFilterInputSchema.optional(),
    position: z.number().int().min(0).max(1000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
export type UpdateSavedViewRequest = z.infer<typeof updateSavedViewRequestSchema>;

export const savedViewListResponseSchema = z.object({ views: z.array(savedViewSchema) });
export type SavedViewListResponse = z.infer<typeof savedViewListResponseSchema>;

export const savedViewResponseSchema = z.object({ view: savedViewSchema });

export const savedViewParamsSchema = z.object({ workspaceId: ulidSchema, viewId: objectIdSchema });

// ------------------------------------------------------------------ mutations

export const createTicketRequestSchema = z.object({
  subject: labelSchema(250),
  customer: z.object({ email: emailSchema, name: labelSchema(100).optional() }),
  /** The customer's request, recorded as the first (inbound) message. */
  text: messageTextSchema,
  priority: ticketPrioritySchema.default('normal'),
  tags: tagListSchema.default([]),
  assigneeId: ulidSchema.nullable().default(null),
});
export type CreateTicketRequest = z.infer<typeof createTicketRequestSchema>;

export const replyRequestSchema = z.object({
  text: messageTextSchema,
  /** Optional rich version; sanitised with the same allowlist as inbound mail. */
  html: z.string().max(200_000).optional(),
  /** Status after the reply (default `pending`: waiting on the customer). */
  status: z.enum(['open', 'pending', 'resolved']).default('pending'),
});
export type ReplyRequest = z.infer<typeof replyRequestSchema>;

export const noteRequestSchema = z.object({ text: messageTextSchema });
export type NoteRequest = z.infer<typeof noteRequestSchema>;

export const messageResultSchema = z.object({ message: messageSchema, ticket: ticketSchema });
export type MessageResult = z.infer<typeof messageResultSchema>;

export const updateTicketRequestSchema = z
  .object({
    subject: labelSchema(250).optional(),
    status: ticketStatusSchema.optional(),
    priority: ticketPrioritySchema.optional(),
    /** Replaces the tag list. */
    tags: tagListSchema.optional(),
    category: labelSchema(60).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'provide at least one field');
export type UpdateTicketRequest = z.infer<typeof updateTicketRequestSchema>;

export const assignTicketRequestSchema = z.object({ assigneeId: ulidSchema.nullable() });
export type AssignTicketRequest = z.infer<typeof assignTicketRequestSchema>;

export const mergeTicketsRequestSchema = z.object({
  sourceTicketIds: z
    .array(objectIdSchema)
    .min(1)
    .max(10)
    .refine((ids) => new Set(ids).size === ids.length, 'ids must be unique'),
});
export type MergeTicketsRequest = z.infer<typeof mergeTicketsRequestSchema>;

export const bulkActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status'), status: ticketStatusSchema }),
  z.object({ type: z.literal('priority'), priority: ticketPrioritySchema }),
  z.object({ type: z.literal('assign'), assigneeId: ulidSchema.nullable() }),
  z.object({ type: z.literal('addTags'), tags: tagListSchema.pipe(z.array(z.string()).min(1)) }),
  z.object({
    type: z.literal('removeTags'),
    tags: tagListSchema.pipe(z.array(z.string()).min(1)),
  }),
]);
export type BulkAction = z.infer<typeof bulkActionSchema>;

export const bulkTicketsRequestSchema = z.object({
  ticketIds: z
    .array(objectIdSchema)
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, 'ids must be unique'),
  action: bulkActionSchema,
  /**
   * Optimistic concurrency: ticket id -> the `updatedAt` the client last saw. A ticket that
   * changed since is left alone and reported as `conflict` (with its current state), so an
   * Undo can never overwrite a colleague's change. Tickets not listed are applied as before.
   */
  expectedUpdatedAt: z
    .record(objectIdSchema, isoDateTimeSchema)
    .refine((m) => Object.keys(m).length <= 100, 'at most 100 entries')
    .optional(),
});
export type BulkTicketsRequest = z.infer<typeof bulkTicketsRequestSchema>;

export const bulkTicketsResponseSchema = z.object({
  results: z.array(
    z.object({
      id: objectIdSchema,
      /** `conflict`: the ticket changed after `expectedUpdatedAt` (nothing was written). */
      outcome: z.enum(['updated', 'unchanged', 'not_found', 'conflict']),
      /** The ticket after the action (null when not found), so lists update without refetching. */
      ticket: ticketSchema.nullable(),
    }),
  ),
});
export type BulkTicketsResponse = z.infer<typeof bulkTicketsResponseSchema>;

// ------------------------------------------------------------------ trash (delete, restore, purge)

/** Days a deleted ticket stays restorable in the trash before it is purged for good. */
export const TICKET_TRASH_DAYS = 30;

/**
 * Why a ticket was deleted: `deleted` (removed by an admin, e.g. an erasure request) or `spam`.
 * Spam is a delete with that label; there is no sender block yet (inbound mail from the same
 * address opens a new ticket).
 */
export const TICKET_DELETE_REASONS = ['deleted', 'spam'] as const;
export const ticketDeleteReasonSchema = z.enum(TICKET_DELETE_REASONS);
export type TicketDeleteReason = z.infer<typeof ticketDeleteReasonSchema>;

export const ticketDeletionSchema = z.object({
  deletedAt: isoDateTimeSchema,
  /** Member who deleted it (null when the member was since removed or a system job did it). */
  deletedBy: ulidSchema.nullable(),
  reason: ticketDeleteReasonSchema,
  /** The purge job removes the ticket and everything tied to it after this time. */
  purgeAfter: isoDateTimeSchema,
});
export type TicketDeletion = z.infer<typeof ticketDeletionSchema>;

/** A ticket in the trash: its last state plus who deleted it and when it is purged. */
export const trashedTicketSchema = z.object({
  ticket: ticketSchema,
  deletion: ticketDeletionSchema,
});
export type TrashedTicket = z.infer<typeof trashedTicketSchema>;

export const ticketTrashQuerySchema = z.object({
  /** Opaque cursor from the previous page's `nextCursor`. */
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,512}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type TicketTrashQuery = z.infer<typeof ticketTrashQuerySchema>;

export const ticketTrashResponseSchema = z.object({
  /** Most recently deleted first. */
  tickets: z.array(trashedTicketSchema),
  nextCursor: z.string().nullable(),
});
export type TicketTrashResponse = z.infer<typeof ticketTrashResponseSchema>;

/** `DELETE /tickets/:ticketId?reason=spam` (default `deleted`). */
export const deleteTicketQuerySchema = z.object({
  reason: ticketDeleteReasonSchema.default('deleted'),
});
export type DeleteTicketQuery = z.infer<typeof deleteTicketQuerySchema>;

export const bulkDeleteTicketsRequestSchema = z.object({
  ticketIds: z
    .array(objectIdSchema)
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, 'ids must be unique'),
  reason: ticketDeleteReasonSchema.default('deleted'),
});
export type BulkDeleteTicketsRequest = z.infer<typeof bulkDeleteTicketsRequestSchema>;

export const bulkDeleteTicketsResponseSchema = z.object({
  results: z.array(
    z.object({
      id: objectIdSchema,
      /** `not_found`: unknown, another workspace's, or already in the trash. */
      outcome: z.enum(['deleted', 'not_found']),
    }),
  ),
});
export type BulkDeleteTicketsResponse = z.infer<typeof bulkDeleteTicketsResponseSchema>;

/**
 * "Delete permanently now" (erasure requests): the caller types the ticket number to confirm. Only
 * a ticket already in the trash can be purged.
 */
export const purgeTicketRequestSchema = z.object({
  confirmNumber: z.number().int().positive(),
});
export type PurgeTicketRequest = z.infer<typeof purgeTicketRequestSchema>;

// ------------------------------------------------------------------ SLA policies

export const slaPolicySchema = z.object({
  priority: ticketPrioritySchema,
  firstResponseMins: z.number().int().positive(),
  resolutionMins: z.number().int().positive(),
  updatedAt: isoDateTimeSchema,
});
export type SlaPolicy = z.infer<typeof slaPolicySchema>;

export const slaPolicyListResponseSchema = z.object({ policies: z.array(slaPolicySchema) });
export type SlaPolicyListResponse = z.infer<typeof slaPolicyListResponseSchema>;

const MINUTES_PER_YEAR = 525_600;
export const upsertSlaPolicyRequestSchema = z
  .object({
    firstResponseMins: z.number().int().min(1).max(MINUTES_PER_YEAR),
    resolutionMins: z.number().int().min(1).max(MINUTES_PER_YEAR),
  })
  .refine((v) => v.resolutionMins >= v.firstResponseMins, {
    error: 'resolution target must not be shorter than the first-response target',
    path: ['resolutionMins'],
  });
export type UpsertSlaPolicyRequest = z.infer<typeof upsertSlaPolicyRequestSchema>;

export const slaPolicyParamsSchema = z.object({
  workspaceId: ulidSchema,
  priority: ticketPrioritySchema,
});

// ------------------------------------------------------------------ email channels

export const WEBHOOK_PROVIDERS = ['postmark', 'sendgrid', 'mailgun'] as const;
export const webhookProviderSchema = z.enum(WEBHOOK_PROVIDERS);
export type WebhookProvider = z.infer<typeof webhookProviderSchema>;

/**
 * Public plus-address key: lower-case letters, digits and hyphens (no dots), 3-48 characters.
 * Vanity keys are the workspace slug or `<slug>--<suffix>`: slugs never contain `--`, so a key
 * can never be read as another workspace's slug (review H1).
 */
export const addressKeySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9]|--?(?=[a-z0-9])){2,47}$/,
    'use 3-48 lower-case letters, digits and hyphens',
  );

export const channelSchema = z.object({
  id: ulidSchema,
  name: z.string(),
  type: z.literal('email'),
  /** Key in the plus-address of the shared inbox: `inbox+<addressKey>@domain`. */
  addressKey: z.string(),
  /** The customer-facing support address (plus-addressed shared inbox), when IMAP is configured. */
  address: z.string().nullable(),
  /** Paid-provider webhook this channel accepts, if any. */
  webhookProvider: webhookProviderSchema.nullable(),
  /** Address configured at the webhook provider, used as Reply-To for webhook channels. */
  providerAddress: z.string().nullable(),
  basicAuthUser: z.string().nullable(),
  hasSigningKey: z.boolean(),
  enabled: z.boolean(),
  createdAt: isoDateTimeSchema,
});
export type Channel = z.infer<typeof channelSchema>;

export const channelListResponseSchema = z.object({ channels: z.array(channelSchema) });
export type ChannelListResponse = z.infer<typeof channelListResponseSchema>;

export const createChannelRequestSchema = z
  .object({
    name: labelSchema(100),
    /** Custom plus-address key (e.g. the workspace slug); a random one when omitted. */
    addressKey: addressKeySchema.optional(),
    webhookProvider: webhookProviderSchema.nullable().default(null),
    providerAddress: emailSchema.optional(),
    /** Mailgun account HTTP webhook signing key (stored encrypted). */
    mailgunSigningKey: z.string().min(16).max(256).optional(),
    /** SendGrid: also require HTTP basic auth (always on for Postmark). */
    basicAuth: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.webhookProvider === 'mailgun' && !v.mailgunSigningKey) {
      ctx.addIssue({
        code: 'custom',
        path: ['mailgunSigningKey'],
        message: 'required for mailgun',
      });
    }
    if (v.webhookProvider !== 'mailgun' && v.mailgunSigningKey) {
      ctx.addIssue({ code: 'custom', path: ['mailgunSigningKey'], message: 'mailgun only' });
    }
  });
export type CreateChannelRequest = z.infer<typeof createChannelRequestSchema>;

/** Secrets are shown exactly once (creation and rotation); only hashes/ciphertext are stored. */
export const channelSecretsSchema = z.object({
  /** Webhook URL (path + secret route key) to configure at the provider; null for IMAP-only. */
  webhookUrl: z.string().nullable(),
  basicAuth: z.object({ username: z.string(), password: z.string() }).nullable(),
});
export type ChannelSecrets = z.infer<typeof channelSecretsSchema>;

export const channelWithSecretsResponseSchema = z.object({
  channel: channelSchema,
  secrets: channelSecretsSchema,
});
export type ChannelWithSecretsResponse = z.infer<typeof channelWithSecretsResponseSchema>;

export const channelParamsSchema = z.object({ workspaceId: ulidSchema, channelId: ulidSchema });

// ------------------------------------------------------------------ inbound webhooks

export const inboundEmailParamsSchema = z.object({
  provider: webhookProviderSchema,
  routeKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

// ------------------------------------------------------------------ inbound quarantine (RM1)

export const quarantineParamsSchema = z.object({
  workspaceId: ulidSchema,
  quarantineId: objectIdSchema,
});

export const quarantineListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** ISO time: entries strictly older than this (paging). */
  before: isoDateTimeSchema.optional(),
});

/** Inbound mail held back by a flood cap (metadata only; the content is never listed). */
export const quarantineEntrySchema = z.object({
  id: objectIdSchema,
  reason: z.enum(['poison', 'transient_exhausted', 'throttled']),
  messageId: z.string().nullable(),
  from: z.string().nullable(),
  subject: z.string().nullable(),
  senderVerified: z.boolean(),
  size: z.number().int().nonnegative(),
  /** `none`: only metadata was kept (storage budget), so it cannot be released. */
  payload: z.enum(['full', 'truncated', 'none']),
  releasable: z.boolean(),
  releasedAt: isoDateTimeSchema.nullable(),
  releasedTicketId: objectIdSchema.nullable(),
  createdAt: isoDateTimeSchema,
});
export type QuarantineEntry = z.infer<typeof quarantineEntrySchema>;

export const quarantineListResponseSchema = z.object({
  entries: z.array(quarantineEntrySchema),
  /** Messages over the record cap that were only counted (not stored), last 7 days. */
  summarised: z.number().int().nonnegative(),
});
export type QuarantineListResponse = z.infer<typeof quarantineListResponseSchema>;

export const releaseQuarantineResponseSchema = z.object({
  /** `duplicate`: the same Message-ID was already ingested (for example redelivered). */
  status: z.enum(['accepted', 'duplicate']),
  ticketId: objectIdSchema.nullable(),
});
export type ReleaseQuarantineResponse = z.infer<typeof releaseQuarantineResponseSchema>;

export const inboundEmailResponseSchema = z.object({
  status: z.enum(['accepted', 'duplicate', 'ignored', 'throttled']),
});
export type InboundEmailResponse = z.infer<typeof inboundEmailResponseSchema>;
