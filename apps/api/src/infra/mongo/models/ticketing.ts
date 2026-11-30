/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions (and the driver WriteConcern) as classes; schema definitions are plain option objects by design */
import { Schema, type Connection, type Model, type Types } from 'mongoose';
import type {
  DeliveryStatus,
  MessageDirection,
  TicketChannel,
  TicketPriority,
  TicketStatus,
} from '@resolve/shared';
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
  counts: { inbound: number; outbound: number; notes: number };
  mergedIntoId: ObjectId | null;
  /** Random token in the Reply-To plus-address, a threading fallback when headers are lost. */
  replyToken: string;
  /** Opened by inbound mail whose sender failed authentication (SPF/DKIM/DMARC), review M1. */
  unverifiedSender: boolean;
  createdAt: Date;
  updatedAt: Date;
}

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
    },
    mergedIntoId: { type: Schema.Types.ObjectId, default: null },
    replyToken: { type: String, required: true },
    unverifiedSender: { type: Boolean, default: false },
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
ticketSchema.index(
  { workspaceId: 1, slaDueAt: 1, _id: 1 },
  { partialFilterExpression: { status: { $in: ['open', 'pending'] } } },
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
  delivery: {
    status: DeliveryStatus;
    attempts: number;
    lastError: string | null;
    sentAt: Date | null;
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
    text: { type: String, required: true },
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
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    attachmentsOmitted: { type: Number, default: 0 },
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
 * flood cap was reached. The raw message (capped) is kept for inspection and later import, so a
 * single bad message can never block the shared inbox (review C1). System collection: poison mail
 * may not be routable to any workspace; `routedWorkspaceId` records it when known.
 */
export interface InboundQuarantineDoc {
  _id: Types.ObjectId;
  source: 'imap' | 'webhook';
  reason: 'poison' | 'transient_exhausted' | 'throttled';
  mailbox: string | null;
  uid: number | null;
  routedWorkspaceId: string | null;
  messageId: string | null;
  from: string | null;
  subject: string | null;
  error: string | null;
  size: number;
  raw: Buffer | null;
  createdAt: Date;
}

/** Raw bytes kept per quarantined message. */
export const QUARANTINE_RAW_BYTES = 1024 * 1024;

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
      messageId: { type: String, default: null },
      from: { type: String, default: null },
      subject: { type: String, default: null },
      error: { type: String, default: null },
      size: { type: Number, default: 0 },
      raw: { type: Buffer, default: null },
      createdAt: { type: Date, required: true },
    },
    { collection: 'inbound_quarantine', versionKey: false },
  ),
);
quarantineSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 86_400 });
quarantineSchema.index({ routedWorkspaceId: 1, reason: 1, createdAt: -1 });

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
}

export function ticketingModels(connection: Connection): TicketingModels {
  return {
    tickets: model(connection, 'Ticket', ticketSchema),
    messages: model(connection, 'Message', messageSchema),
    customers: model(connection, 'Customer', customerSchema),
    receipts: model(connection, 'InboundReceipt', receiptSchema),
    webhookTokens: model(connection, 'InboundWebhookToken', webhookTokenSchema),
    imapCheckpoints: model(connection, 'ImapCheckpoint', imapCheckpointSchema),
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
