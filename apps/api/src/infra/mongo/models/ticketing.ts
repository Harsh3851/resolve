/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions (and the driver WriteConcern) as classes; schema definitions are plain option objects by design */
import { Schema, type Connection, type Model, type Types } from 'mongoose';
import type {
  AiChatGate,
  AiChatMessageKind,
  AiChatState,
  AiHandoverReason,
  AiResolvedBy,
  DeliveryStatus,
  MessageDirection,
  TicketChannel,
  TicketDeleteReason,
  TicketPriority,
  TicketStatus,
} from '@resolve/shared';
import { ATTACHMENT_NOTES } from '@resolve/shared';
import { markSystemSchema } from '../tenancy-plugin.js';

/*
 * Phase 3 Mongo collections (ARCHITECTURE 3.2). Every tenant schema has `workspaceId` and every
 * index of a tenant collection starts with it (TTL indexes, which never answer queries, aside).
 * Models are used by tenant repositories only; the tenancy plugin guards every operation.
 */

type ObjectId = Types.ObjectId;

// ------------------------------------------------------------------ tickets

export interface TicketSlaDoc {
  firstResponseDueAt: Date | null;
  resolutionDueAt: Date | null;
  firstResponseBreachedAt: Date | null;
  resolutionBreachedAt: Date | null;
}

/**
 * AI-first widget chat state (ADR-0019); absent or null on every other ticket. `summary.intent`
 * is stored masked (as the model returned it, placeholders included): no PII at rest in AI fields.
 */
export interface TicketAiChatDoc {
  state: AiChatState;
  /** AI answers sent. */
  turns: number;
  startedAt: Date;
  lastTurnAt: Date | null;
  /** The visitor message the AI may still answer (conditional writes compare against it). */
  lastInboundId: ObjectId | null;
  /** The latest AI answer (feedback is accepted for it only). */
  lastAnswerId: ObjectId | null;
  /** The visitor message the latest answer replied to (it is answered: no watchdog, no sweep). */
  answeredInboundId?: ObjectId | null;
  handover: { reason: AiHandoverReason; at: Date; gate: AiChatGate; matched: string | null } | null;
  summary: { intent: string | null; sentiment: number | null; topic: string | null } | null;
  resolution: { by: AiResolvedBy; at: Date } | null;
  /** Times an AI resolution was reopened by the visitor (reported, subtracted from resolutions). */
  reopenCount: number;
  lastReopenedAt: Date | null;
  /** Unverified, normalised follow-up email an anonymous visitor left after handover. */
  followUpEmail: string | null;
  followUpEmailChanges: number;
  visitorVerified: boolean;
}

export interface TicketDoc {
  _id: ObjectId;
  workspaceId: string;
  number: number;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  category: string | null;
  sentiment: number | null;
  aiStatus: string | null;
  channel: TicketChannel;
  /** Channel (MySQL id) the conversation arrived on, for Reply-To on outbound mail. */
  channelId: string | null;
  customer: { id: ObjectId; email: string; name: string | null };
  assigneeId: string | null;
  tags: string[];
  sla: TicketSlaDoc;
  /** Earliest pending SLA deadline (index for "due soon" boards); null when none runs. */
  slaDueAt: Date | null;
  slaBreached: boolean;
  firstResponseAt: Date | null;
  resolvedAt: Date | null;
  closedAt: Date | null;
  lastMessageAt: Date;
  /** AI answers are counted in `ai`, never in `outbound` (a human metric). */
  counts: { inbound: number; outbound: number; notes: number; ai?: number };
  /**
   * When the SLA clock started: creation for classic tickets, the handover for AI-first chats
   * (null while the AI still answers). Absent on tickets created before this field: creation.
   */
  slaStartedAt?: Date | null;
  aiChat?: TicketAiChatDoc | null;
  mergedIntoId: ObjectId | null;
  /** Random token in the Reply-To plus-address, a threading fallback when headers are lost. */
  replyToken: string;
  /** Opened by inbound mail whose sender failed authentication (SPF/DKIM/DMARC), review M1. */
  unverifiedSender: boolean;
  /** Merge cue: the existing conversation this ticket's first mail referenced (RL2). */
  possibleDuplicateOfId?: ObjectId | null;
  /** Widget (Phase 7): AI triage waits until an agent opens this anonymous conversation. */
  triageDeferred?: boolean;
  /** Customer satisfaction rating from the CSAT link (Phase 6), one per ticket. */
  csat?: { score: number; comment: string | null; at: Date } | null;
  /** The outstanding CSAT survey: its single-use nonce and expiry (Phase 6). */
  csatRequest?: { nonce: string; sentAt: Date; expiresAt: Date } | null;
  /**
   * Trash (per-ticket delete): set when an admin deletes the ticket. A deleted ticket is invisible
   * to every normal read (repositories match `deletedAt: null`), restorable for
   * TICKET_TRASH_DAYS, then purged with everything tied to it (infra/retention/ticket-purge.ts).
   */
  deletedAt?: Date | null;
  deletedBy?: string | null;
  deleteReason?: TicketDeleteReason | null;
  /** Set when a purge starts, so a concurrent restore cannot bring back a half-purged ticket. */
  purgeStartedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * AI-active chats the backstop sweep may act on (ai/system-repository.ts): not merged, not
 * closed, not in the trash (null also matches tickets stored before the trash existed). The
 * partial index `ai_chat_sweep` uses the same expression, so the query can use it.
 */
export const AI_CHAT_SWEEP_FILTER = {
  'aiChat.state': 'ai_active',
  mergedIntoId: { $type: 'null' },
  deletedAt: null,
  status: { $in: ['open', 'pending', 'resolved'] },
} as const;

const ticketSchema = new Schema<TicketDoc>(
  {
    workspaceId: { type: String, required: true },
    number: { type: Number, required: true },
    subject: { type: String, required: true },
    status: { type: String, enum: ['open', 'pending', 'resolved', 'closed'], required: true },
    priority: { type: String, enum: ['low', 'normal', 'high', 'urgent'], required: true },
    category: { type: String, default: null },
    sentiment: { type: Number, default: null },
    aiStatus: { type: String, default: null },
    channel: { type: String, enum: ['email', 'widget', 'api'], required: true },
    channelId: { type: String, default: null },
    customer: {
      id: { type: Schema.Types.ObjectId, required: true },
      email: { type: String, required: true },
      name: { type: String, default: null },
    },
    assigneeId: { type: String, default: null },
    tags: { type: [String], default: [] },
    sla: {
      firstResponseDueAt: { type: Date, default: null },
      resolutionDueAt: { type: Date, default: null },
      firstResponseBreachedAt: { type: Date, default: null },
      resolutionBreachedAt: { type: Date, default: null },
    },
    slaDueAt: { type: Date, default: null },
    slaBreached: { type: Boolean, default: false },
    firstResponseAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    lastMessageAt: { type: Date, required: true },
    counts: {
      inbound: { type: Number, default: 0 },
      outbound: { type: Number, default: 0 },
      notes: { type: Number, default: 0 },
      ai: { type: Number, default: 0 },
    },
    // No default: absent means "from creation" (classic tickets); null means not started yet.
    slaStartedAt: { type: Date },
    aiChat: {
      type: new Schema(
        {
          state: {
            type: String,
            enum: ['ai_active', 'ai_resolved', 'handed_over'],
            required: true,
          },
          turns: { type: Number, default: 0 },
          startedAt: { type: Date, required: true },
          lastTurnAt: { type: Date, default: null },
          lastInboundId: { type: Schema.Types.ObjectId, default: null },
          lastAnswerId: { type: Schema.Types.ObjectId, default: null },
          answeredInboundId: { type: Schema.Types.ObjectId, default: null },
          handover: {
            type: new Schema(
              {
                reason: { type: String, required: true },
                at: { type: Date, required: true },
                gate: { type: String, required: true },
                matched: { type: String, default: null },
              },
              { _id: false },
            ),
            default: null,
          },
          summary: {
            type: new Schema(
              {
                intent: { type: String, default: null },
                sentiment: { type: Number, default: null },
                topic: { type: String, default: null },
              },
              { _id: false },
            ),
            default: null,
          },
          resolution: {
            type: new Schema(
              {
                by: { type: String, enum: ['visitor_confirmed', 'assumed_idle'], required: true },
                at: { type: Date, required: true },
              },
              { _id: false },
            ),
            default: null,
          },
          reopenCount: { type: Number, default: 0 },
          lastReopenedAt: { type: Date, default: null },
          followUpEmail: { type: String, default: null },
          followUpEmailChanges: { type: Number, default: 0 },
          visitorVerified: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      default: null,
    },
    mergedIntoId: { type: Schema.Types.ObjectId, default: null },
    replyToken: { type: String, required: true },
    unverifiedSender: { type: Boolean, default: false },
    possibleDuplicateOfId: { type: Schema.Types.ObjectId, default: null },
    triageDeferred: { type: Boolean, default: false },
    csat: {
      type: new Schema(
        {
          score: { type: Number, required: true },
          comment: { type: String, default: null },
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    csatRequest: {
      type: new Schema(
        {
          nonce: { type: String, required: true },
          sentAt: { type: Date, required: true },
          expiresAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: String, default: null },
    deleteReason: { type: String, enum: ['deleted', 'spam'], default: null },
    purgeStartedAt: { type: Date, default: null },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'tickets', versionKey: false, minimize: false },
);
ticketSchema.index({ workspaceId: 1, number: 1 }, { unique: true });
ticketSchema.index({ workspaceId: 1, status: 1, lastMessageAt: -1, _id: -1 });
ticketSchema.index({ workspaceId: 1, lastMessageAt: -1, _id: -1 });
ticketSchema.index({ workspaceId: 1, createdAt: -1, _id: -1 });
ticketSchema.index({ workspaceId: 1, assigneeId: 1, status: 1, lastMessageAt: -1 });
ticketSchema.index({ workspaceId: 1, 'customer.email': 1, lastMessageAt: -1 });
ticketSchema.index({ workspaceId: 1, tags: 1, lastMessageAt: -1 });
ticketSchema.index({ workspaceId: 1, replyToken: 1 }, { unique: true });
// Analytics rollups (Phase 6): one range scan per metric and local day.
ticketSchema.index(
  { workspaceId: 1, resolvedAt: 1 },
  { partialFilterExpression: { resolvedAt: { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, firstResponseAt: 1 },
  { partialFilterExpression: { firstResponseAt: { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, 'csat.at': 1 },
  { partialFilterExpression: { 'csat.at': { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, 'sla.firstResponseBreachedAt': 1 },
  { partialFilterExpression: { 'sla.firstResponseBreachedAt': { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, 'sla.resolutionBreachedAt': 1 },
  { partialFilterExpression: { 'sla.resolutionBreachedAt': { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, slaDueAt: 1, _id: 1 },
  { partialFilterExpression: { status: { $in: ['open', 'pending'] } } },
);
// Trash view: a workspace's deleted tickets, most recently deleted first.
ticketSchema.index(
  { workspaceId: 1, deletedAt: -1, _id: -1 },
  { partialFilterExpression: { deletedAt: { $type: 'date' } } },
);
// Purge sweep (system scope, every workspace): like a TTL index it never answers a tenant query,
// and being partial it holds only deleted tickets.
ticketSchema.index({ deletedAt: 1 }, { partialFilterExpression: { deletedAt: { $type: 'date' } } });
// AI-first widget chats (ADR-0019): the inbox `ai` filter and the analytics rollup.
ticketSchema.index({ workspaceId: 1, 'aiChat.state': 1, lastMessageAt: -1 });
// Cross-tenant sweep of AI-active chats with no activity (ADR-0019 backstop, ai/sweep.ts).
// Merged, closed and deleted chats are left out (no AI state survives a merge or a delete).
ticketSchema.index(
  { lastMessageAt: 1 },
  { name: 'ai_chat_sweep', partialFilterExpression: AI_CHAT_SWEEP_FILTER },
);
ticketSchema.index(
  { workspaceId: 1, 'aiChat.handover.at': 1 },
  { partialFilterExpression: { 'aiChat.handover.at': { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, 'aiChat.resolution.at': 1 },
  { partialFilterExpression: { 'aiChat.resolution.at': { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, 'aiChat.startedAt': 1 },
  { partialFilterExpression: { 'aiChat.startedAt': { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, 'aiChat.lastReopenedAt': 1 },
  { partialFilterExpression: { 'aiChat.lastReopenedAt': { $type: 'date' } } },
);
ticketSchema.index(
  { workspaceId: 1, subject: 'text', 'customer.email': 'text', 'customer.name': 'text' },
  { name: 'ticket_text', weights: { subject: 5, 'customer.email': 3, 'customer.name': 2 } },
);

// ------------------------------------------------------------------ messages

export interface AttachmentDoc {
  name: string;
  size: number;
  contentType: string;
  sha256: string | null;
  /** GridFS file of the stored content (ADR-0022); null when kept as metadata only. */
  fileId?: ObjectId | null;
  /** Why the content was not stored (AttachmentNote); null when stored or from before storage. */
  note?: string | null;
}

export interface MessageDoc {
  _id: ObjectId;
  workspaceId: string;
  ticketId: ObjectId;
  direction: MessageDirection;
  authorType: 'customer' | 'agent' | 'ai' | 'system';
  authorId: string | null;
  text: string;
  htmlSanitized: string | null;
  email: {
    messageId: string;
    inReplyTo: string | null;
    references: string[];
    from: string | null;
    to: string[];
    cc: string[];
    subject: string | null;
    /** Inbound only: the sender passed SPF/DKIM/DMARC per our receiving server (review M1). */
    senderVerified?: boolean | null;
  } | null;
  attachments: AttachmentDoc[];
  attachmentsOmitted: number;
  /**
   * The ticket this message was first written on, when a merge moved it to another ticket
   * (ADR-0023): a widget visitor only gets download ids for files that come from their own
   * customer. Absent or null on messages that never moved (and on moves before 04-12-2026).
   */
  mergedFromTicketId?: ObjectId | null;
  /**
   * Payment card data masked before storage (infra/privacy/card-mask.ts): how many card numbers
   * and security codes were replaced. Absent when nothing was masked (and on older messages).
   */
  redactions?: { cards: number; cvv: number } | null;
  delivery: {
    status: DeliveryStatus;
    attempts: number;
    lastError: string | null;
    sentAt: Date | null;
  } | null;
  /**
   * AI-first widget chat (ADR-0019): an AI answer (`answer`, authorType `ai`) or a fixed system
   * line written by code (authorType `system`, authorId null).
   */
  ai?: {
    turnId: ObjectId | null;
    kind: AiChatMessageKind;
    citations: { documentId: string; docVersion: number; title: string; anchor: string | null }[];
    /** The AI assistant's name when the line was written (absent on older messages). */
    assistantName?: string | null;
  } | null;
  createdAt: Date;
}

const messageSchema = new Schema<MessageDoc>(
  {
    workspaceId: { type: String, required: true },
    ticketId: { type: Schema.Types.ObjectId, required: true },
    direction: { type: String, enum: ['in', 'out', 'internal'], required: true },
    authorType: { type: String, enum: ['customer', 'agent', 'ai', 'system'], required: true },
    authorId: { type: String, default: null },
    text: {
      type: String,
      // Always present, but it may be empty for a message that is only files (a widget file
      // sent without a caption, a mail with no body; ADR-0023): a built-in `required` would
      // refuse the empty string. A message with neither text nor files is refused.
      required(this: Partial<MessageDoc>) {
        return typeof this.text !== 'string';
      },
      validate: {
        validator(this: Partial<MessageDoc>, v: string) {
          return (
            v.trim().length > 0 ||
            (this.attachments?.length ?? 0) > 0 ||
            (this.attachmentsOmitted ?? 0) > 0 ||
            (this.htmlSanitized ?? '').trim().length > 0
          );
        },
        message: 'a message needs text or files',
      },
    },
    htmlSanitized: { type: String, default: null },
    email: {
      type: new Schema(
        {
          messageId: { type: String, required: true },
          inReplyTo: { type: String, default: null },
          references: { type: [String], default: [] },
          from: { type: String, default: null },
          to: { type: [String], default: [] },
          cc: { type: [String], default: [] },
          subject: { type: String, default: null },
          senderVerified: { type: Boolean, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    attachments: {
      type: [
        new Schema(
          {
            name: { type: String, required: true },
            size: { type: Number, required: true },
            contentType: { type: String, required: true },
            sha256: { type: String, default: null },
            fileId: { type: Schema.Types.ObjectId, default: null },
            note: {
              type: String,
              enum: [...ATTACHMENT_NOTES, null],
              default: null,
            },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    attachmentsOmitted: { type: Number, default: 0 },
    mergedFromTicketId: { type: Schema.Types.ObjectId, default: undefined },
    redactions: {
      type: new Schema({ cards: Number, cvv: Number }, { _id: false }),
      default: undefined,
    },
    delivery: {
      type: new Schema(
        {
          status: { type: String, enum: ['queued', 'sent', 'failed'], required: true },
          attempts: { type: Number, default: 0 },
          lastError: { type: String, default: null },
          sentAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    ai: {
      type: new Schema(
        {
          turnId: { type: Schema.Types.ObjectId, default: null },
          kind: {
            type: String,
            enum: ['answer', 'intro', 'handover', 'resolved', 'takeover', 'notice'],
            required: true,
          },
          citations: {
            type: [
              new Schema(
                {
                  documentId: { type: String, required: true },
                  docVersion: { type: Number, required: true },
                  title: { type: String, required: true },
                  anchor: { type: String, default: null },
                },
                { _id: false },
              ),
            ],
            default: [],
          },
          assistantName: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    createdAt: { type: Date, required: true },
  },
  { collection: 'messages', versionKey: false, minimize: false },
);
messageSchema.index({ workspaceId: 1, ticketId: 1, createdAt: 1, _id: 1 });
messageSchema.index(
  { workspaceId: 1, 'email.messageId': 1 },
  { unique: true, partialFilterExpression: { 'email.messageId': { $type: 'string' } } },
);
// Flood/loop detection: recent inbound messages per customer.
messageSchema.index({ workspaceId: 1, authorId: 1, createdAt: -1 });

// ------------------------------------------------------------------ customers

export interface CustomerDoc {
  _id: ObjectId;
  workspaceId: string;
  /** Canonical (trimmed, NFC, lower-cased) address. */
  email: string;
  name: string | null;
  ticketCount: number;
  /** First mail FROM this customer; outbound mail to customers who never wrote is capped (H2). */
  firstInboundAt: Date | null;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const customerSchema = new Schema<CustomerDoc>(
  {
    workspaceId: { type: String, required: true },
    email: { type: String, required: true },
    name: { type: String, default: null },
    ticketCount: { type: Number, default: 0 },
    firstInboundAt: { type: Date, default: null },
    lastSeenAt: { type: Date, required: true },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'customers', versionKey: false },
);
customerSchema.index({ workspaceId: 1, email: 1 }, { unique: true });

// ------------------------------------------------------------------ inbound receipts / replay

export interface InboundReceiptDoc {
  _id: ObjectId;
  workspaceId: string;
  provider: string;
  /** RFC 5322 Message-ID (without angle brackets): the idempotency key of inbound mail. */
  providerMessageId: string;
  outcome: 'ticket' | 'ignored' | 'throttled';
  reason: string | null;
  /** Lower-cased sender domain (flood caps per domain, review M2). */
  senderDomain: string | null;
  /** The sender passed authentication (domain caps count unverified mail only, RM1). */
  senderVerified?: boolean;
  /** A verified known customer: exempt from, and not counted by, the workspace caps (RM1). */
  exempt?: boolean;
  ticketId: ObjectId | null;
  receivedAt: Date;
}

const receiptSchema = new Schema<InboundReceiptDoc>(
  {
    workspaceId: { type: String, required: true },
    provider: { type: String, required: true },
    providerMessageId: { type: String, required: true },
    outcome: { type: String, enum: ['ticket', 'ignored', 'throttled'], required: true },
    reason: { type: String, default: null },
    senderDomain: { type: String, default: null },
    senderVerified: { type: Boolean, default: false },
    exempt: { type: Boolean, default: false },
    ticketId: { type: Schema.Types.ObjectId, default: null },
    receivedAt: { type: Date, required: true },
  },
  { collection: 'inbound_receipts', versionKey: false },
);
// One receipt per Message-ID per workspace, whatever provider delivered it (IMAP and a webhook
// may both see the same mail).
receiptSchema.index({ workspaceId: 1, providerMessageId: 1 }, { unique: true });
receiptSchema.index({ workspaceId: 1, receivedAt: -1 });
receiptSchema.index({ workspaceId: 1, senderDomain: 1, receivedAt: -1 });
receiptSchema.index({ receivedAt: 1 }, { expireAfterSeconds: 30 * 86_400 });

/** Mailgun webhook `token` replay cache (5 min signature window, kept 15 min). */
export interface WebhookTokenDoc {
  _id: ObjectId;
  workspaceId: string;
  provider: string;
  token: string;
  createdAt: Date;
}

const webhookTokenSchema = new Schema<WebhookTokenDoc>(
  {
    workspaceId: { type: String, required: true },
    provider: { type: String, required: true },
    token: { type: String, required: true },
    createdAt: { type: Date, required: true },
  },
  { collection: 'inbound_webhook_tokens', versionKey: false },
);
webhookTokenSchema.index({ workspaceId: 1, provider: 1, token: 1 }, { unique: true });
webhookTokenSchema.index({ createdAt: 1 }, { expireAfterSeconds: 15 * 60 });

// ------------------------------------------------------------------ IMAP checkpoints (system)

/** Per mailbox: UIDVALIDITY + last processed UID (ARCHITECTURE 7.1). System collection. */
export interface ImapCheckpointDoc {
  /** `<user>|<mailbox>` */
  _id: string;
  uidValidity: string;
  lastUid: number;
  /** UID of a message whose handling keeps failing transiently, and how often it failed. */
  failingUid: number | null;
  failures: number;
  updatedAt: Date;
}

const imapCheckpointSchema = markSystemSchema(
  new Schema<ImapCheckpointDoc>(
    {
      _id: { type: String, required: true },
      uidValidity: { type: String, required: true },
      lastUid: { type: Number, required: true },
      failingUid: { type: Number, default: null },
      failures: { type: Number, default: 0 },
      updatedAt: { type: Date, required: true },
    },
    { collection: 'imap_checkpoints', versionKey: false },
  ),
);

// ------------------------------------------------------------------ inbound quarantine (system)

/**
 * Inbound mail that was not turned into a ticket because handling it failed (poison message) or a
 * flood cap was reached. A capped payload is kept for inspection and admin release, so a single
 * bad message can never block the shared inbox (review C1). System collection: poison mail may
 * not be routable to any workspace; `routedWorkspaceId` records it when known.
 *
 * Storage is budgeted (re-review RH3, `infra/mail/quarantine-store.ts`): only some records keep a
 * payload (the raw MIME of poison mail, or the normalised mail of throttled mail for release), the
 * rest keep metadata only, and beyond a record cap mail is only counted in hourly summary records.
 * Everything expires after QUARANTINE_RETENTION_DAYS.
 */
export interface InboundQuarantineDoc {
  _id: Types.ObjectId;
  source: 'imap' | 'webhook';
  reason: 'poison' | 'transient_exhausted' | 'throttled';
  mailbox: string | null;
  uid: number | null;
  routedWorkspaceId: string | null;
  /** Channel the mail arrived on (release re-delivers through it). */
  channelId: string | null;
  /** Sender authentication verdict at arrival (kept on release). */
  senderVerified: boolean;
  messageId: string | null;
  from: string | null;
  subject: string | null;
  error: string | null;
  /** Size of the original message in bytes (when known). */
  size: number;
  /** Raw MIME (poison mail only), capped at QUARANTINE_PAYLOAD_BYTES. */
  raw: Buffer | null;
  /** Normalised mail as JSON (throttled mail; what an admin release ingests). */
  email: string | null;
  /** Bytes of `raw` + `email` stored (the storage budget counts these). */
  storedBytes: number;
  /** full | truncated (raw cut at the cap) | none (metadata only: over a budget or too large). */
  payload: 'full' | 'truncated' | 'none';
  /** Set on hourly summary records: how many messages were only counted, not stored. */
  summaryKey: string | null;
  count: number;
  releasedAt: Date | null;
  releasedTicketId: string | null;
  createdAt: Date;
  expiresAt: Date;
}

/** Payload bytes kept per quarantined message. */
export const QUARANTINE_PAYLOAD_BYTES = 512 * 1024;
/** Every quarantine record (payload, metadata, summary) expires after this many days. */
export const QUARANTINE_RETENTION_DAYS = 7;

const quarantineSchema = markSystemSchema(
  new Schema<InboundQuarantineDoc>(
    {
      source: { type: String, enum: ['imap', 'webhook'], required: true },
      reason: {
        type: String,
        enum: ['poison', 'transient_exhausted', 'throttled'],
        required: true,
      },
      mailbox: { type: String, default: null },
      uid: { type: Number, default: null },
      routedWorkspaceId: { type: String, default: null },
      channelId: { type: String, default: null },
      senderVerified: { type: Boolean, default: false },
      messageId: { type: String, default: null },
      from: { type: String, default: null },
      subject: { type: String, default: null },
      error: { type: String, default: null },
      size: { type: Number, default: 0 },
      raw: { type: Buffer, default: null },
      email: { type: String, default: null },
      storedBytes: { type: Number, default: 0 },
      payload: { type: String, enum: ['full', 'truncated', 'none'], default: 'none' },
      summaryKey: { type: String, default: null },
      count: { type: Number, default: 1 },
      releasedAt: { type: Date, default: null },
      releasedTicketId: { type: String, default: null },
      createdAt: { type: Date, required: true },
      expiresAt: { type: Date, required: true },
    },
    { collection: 'inbound_quarantine', versionKey: false },
  ),
);
quarantineSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
quarantineSchema.index({ createdAt: -1 }); // global hourly/daily budgets
quarantineSchema.index({ routedWorkspaceId: 1, reason: 1, createdAt: -1 });
quarantineSchema.index(
  { summaryKey: 1 },
  { unique: true, partialFilterExpression: { summaryKey: { $type: 'string' } } },
);

// ------------------------------------------------------------------ saved views (tenant)

/** A saved inbox filter: personal (its owner only) or shared with the workspace. */
export interface SavedViewDoc {
  _id: Types.ObjectId;
  workspaceId: string;
  name: string;
  scope: 'personal' | 'shared';
  ownerId: string;
  /** List query values as strings (what the web passes to listTickets). */
  filters: Record<string, string>;
  position: number;
  createdAt: Date;
  updatedAt: Date;
}

const savedViewSchema = new Schema<SavedViewDoc>(
  {
    workspaceId: { type: String, required: true },
    name: { type: String, required: true },
    scope: { type: String, enum: ['personal', 'shared'], required: true },
    ownerId: { type: String, required: true },
    filters: { type: Schema.Types.Mixed, default: {} },
    position: { type: Number, default: 0 },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'saved_views', versionKey: false, minimize: false },
);
savedViewSchema.index({ workspaceId: 1, scope: 1, ownerId: 1, position: 1 });

// ------------------------------------------------------------------ registry

function model<T>(connection: Connection, name: string, schema: Schema<T>): Model<T> {
  return (connection.models[name] as Model<T> | undefined) ?? connection.model<T>(name, schema);
}

export interface TicketingModels {
  tickets: Model<TicketDoc>;
  messages: Model<MessageDoc>;
  customers: Model<CustomerDoc>;
  receipts: Model<InboundReceiptDoc>;
  webhookTokens: Model<WebhookTokenDoc>;
  imapCheckpoints: Model<ImapCheckpointDoc>;
  quarantine: Model<InboundQuarantineDoc>;
  savedViews: Model<SavedViewDoc>;
}

export function ticketingModels(connection: Connection): TicketingModels {
  return {
    tickets: model(connection, 'Ticket', ticketSchema),
    messages: model(connection, 'Message', messageSchema),
    customers: model(connection, 'Customer', customerSchema),
    receipts: model(connection, 'InboundReceipt', receiptSchema),
    webhookTokens: model(connection, 'InboundWebhookToken', webhookTokenSchema),
    imapCheckpoints: model(connection, 'ImapCheckpoint', imapCheckpointSchema),
    savedViews: model(connection, 'SavedView', savedViewSchema),
    quarantine: model(connection, 'InboundQuarantine', quarantineSchema),
  };
}

/** True for a duplicate-key error (E11000), optionally on an index whose name contains `index`. */
export function isMongoDuplicate(err: unknown, index?: string): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code !== 11000) return false;
  return index === undefined || (typeof e.message === 'string' && e.message.includes(index));
}
