import { randomBytes } from 'node:crypto';
import {
  AI_HANDOVER_TAG,
  AI_RESOLVED_TAG,
  hasPermission,
  type AiChatGate,
  type AiChatMessageKind,
  type AiChatState,
  type AiHandoverReason,
  type AiResolvedBy,
  type AuditAction,
  type BulkTicketsRequest,
  type BulkTicketsResponse,
  type CreateTicketRequest,
  type MergeTicketsRequest,
  type MessageResult,
  type NoteRequest,
  type ReplyRequest,
  type SseActor,
  type Message,
  type Ticket,
  type TicketCountsResponse,
  type TicketMessagesResponse,
  type TicketDetailResponse,
  type TicketListQuery,
  type TicketListResponse,
  type TicketPriority,
  type TicketStatus,
  type UpdateTicketRequest,
  ticketListQuerySchema,
} from '@resolve/shared';
import mongoose, { type Connection, type UpdateQuery } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { ulid } from '../../infra/ids.js';
import type { JobQueue, JobSpec } from '../../infra/jobs/queue.js';
import type { SenderReputation } from '../../infra/mail/guarded-mailer.js';
import { addressOf } from '../../infra/mail/mailer.js';
import type { MessageDoc, TicketAiChatDoc, TicketDoc } from '../../infra/mongo/models/ticketing.js';
import type { StoredFile } from '../../infra/storage/attachment-store.js';
import {
  runOutboxTransaction,
  TransactionConflictError,
  type OutboxTx,
} from '../../infra/mongo/outbox.js';
import { op } from '../../infra/mongo/trusted.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditRecord } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import type { InboundEmail } from '../inbound/email.js';
import { sseActorOf, SYSTEM_ACTOR } from '../realtime/publisher.js';
import type { SlaService } from '../sla/service.js';
import type { WorkspacesService } from '../workspaces/service.js';
import {
  isQuotaError,
  type AttachmentService,
  type OfferedFile,
  type StoredBatch,
} from './attachments.js';
import { isPreviewable, toMessage, toMessageSummary, toTicket } from './mapping.js';
import {
  QUOTED_ID_LOOKBACK_MS,
  decodeCursor,
  ticketsRepository,
  toObjectId,
  type TicketsRepository,
} from './repository.js';
import {
  initialSla,
  pendingDeadlines,
  reopenSla,
  retargetSla,
  slaJobs,
  slaSummary,
  type SlaTargets,
} from './sla-timers.js';
import { maskPaymentCards } from '../../infra/privacy/card-mask.js';
import { TAKEOVER_TEXT } from '../widget/ai-copy.js';

export const MAIL_SEND_JOB = 'mail.send';
/**
 * `delivery.lastError` of a reply whose ticket was deleted before it was sent: the reply is
 * marked failed (so it can be retried) and restoring the ticket queues it again.
 */
export const DELIVERY_HELD_TICKET_DELETED = 'Not sent: the ticket was deleted before sending';
export const AUDIT_RECORD_JOB = 'audit.record';
const THREAD_LIMIT = 500;
/** Inbox badge counts are cached this long per workspace and caller. */
const COUNTS_TTL_MS = 5_000;
/** More than this many inbound mails from one customer in 10 minutes is treated as a loop. */
const FLOOD_LIMIT = 30;
const FLOOD_WINDOW_MS = 10 * 60_000;

type ObjectId = mongoose.Types.ObjectId;

export interface TicketsServiceDeps {
  connection: Connection;
  jobs: JobQueue;
  clock: Clock;
  sla: SlaService;
  workspaces: WorkspacesService;
  logger: Logger;
  /** Right-hand side of generated Message-IDs. */
  messageIdDomain: string;
  /** MAIL_FROM (the address part is the outbound sender). */
  mailFrom: string;
  mailMaxAttempts: number;
  /** Resolves once collections and indexes exist (first transaction waits for it). */
  ready?: () => Promise<void>;
  inboundLimits?: Partial<InboundLimits>;
  /**
   * Called inside the transaction that stores a customer message (API create, inbound mail), so
   * work it enqueues (AI triage, Phase 5) exists if and only if the message commits.
   */
  onCustomerMessage?: (tx: OutboxTx, event: CustomerMessageEvent) => void;
  /** Attachment content storage (ADR-0022); without it attachments stay metadata only. */
  attachments?: AttachmentService;
  /**
   * AI-first widget chat (ADR-0019): called inside the transaction that stores a visitor message
   * the AI assistant should answer, so the answer job and its watchdog exist iff it commits.
   */
  onAiChatMessage?: (tx: OutboxTx, event: AiChatMessageEvent) => void;
  /** Called inside the transaction that stores an AI answer (assumed-resolution check). */
  onAiAnswer?: (tx: OutboxTx, event: AiAnswerEvent) => void;
  /**
   * The workspace's current AI assistant name (widget settings), stored on AI-authored lines so
   * agents see the name the visitor saw even after a rename. Null: widget inactive.
   */
  aiAssistantName?: (workspaceId: string) => Promise<string | null>;
}

/** A visitor message of an AI-active widget conversation was stored. */
export interface AiChatMessageEvent {
  workspaceId: string;
  ticketId: string;
  messageId: string;
  at: Date;
}

/** The AI assistant's answer was stored. */
export interface AiAnswerEvent {
  workspaceId: string;
  ticketId: string;
  answerMessageId: string;
  at: Date;
}

/** A customer message was stored (new ticket or a reply on an existing one). */
export interface CustomerMessageEvent {
  workspaceId: string;
  ticketId: string;
  messageId: string;
  created: boolean;
  /** Where the message came from; widget triage is gated by the widget (Phase 7 review H1). */
  source?: 'email' | 'api' | 'widget';
}

/** Ticket fields the AI layer may set (Phase 5); priority changes retarget the SLA. */
export interface AiTicketPatch {
  aiStatus: string;
  category?: string | null;
  priority?: TicketPriority;
  sentiment?: number | null;
}

/** Who performs a change: an API principal or the system (inbound mail, SLA jobs). */
interface Actor {
  sse: SseActor;
  audit: AuditRecord['actor'];
  /** Member id for `assignee=me` and message authorship. */
  userId: string | null;
  ctx: TenantContext | null;
}

function actorFromContext(ctx: TenantContext): Actor {
  return {
    sse: sseActorOf(ctx.principal),
    audit:
      ctx.principal.kind === 'user'
        ? { type: 'user', id: ctx.principal.userId }
        : { type: 'api_key', id: ctx.principal.keyId },
    userId: ctx.principal.kind === 'user' ? ctx.principal.userId : null,
    ctx,
  };
}

const SYSTEM: Actor = { sse: SYSTEM_ACTOR, audit: { type: 'system' }, userId: null, ctx: null };
/** An end customer in the chat widget (Phase 7): not a member, audited as anonymous. */
const WIDGET_VISITOR: Actor = {
  sse: SYSTEM_ACTOR,
  audit: { type: 'anonymous' },
  userId: null,
  ctx: null,
};

/** A widget conversation as the widget module sees it (Phase 7). */
export interface WidgetConversationState {
  id: string;
  status: TicketStatus;
  createdAt: Date;
  merged: boolean;
  /** An agent has replied (the visitor is a real conversation partner, review H2). */
  answered: boolean;
  /** AI-first chat state (ADR-0019), null for classic conversations. */
  ai: {
    state: AiChatState;
    turns: number;
    handoverReason: AiHandoverReason | null;
    lastAnswerId: string | null;
    followUpEmail: string | null;
    followUpEmailChanges: number;
    visitorVerified: boolean;
  } | null;
}

/** A public message of a widget conversation (internal notes never appear). */
export interface WidgetThreadMessage {
  id: string;
  direction: 'in' | 'out';
  /** `ai`: an AI answer; `system`: a fixed line written by code; `agent`: any other reply. */
  author: 'visitor' | 'agent' | 'ai' | 'system';
  /** Empty for a message that is only files. */
  text: string;
  /**
   * The files on the message as the visitor may see them (ADR-0023): a download id only for
   * stored content, the verified type and whether it is a raster image.
   */
  attachments: {
    id: string | null;
    name: string;
    size: number;
    contentType: string;
    previewable: boolean;
  }[];
  createdAt: Date;
  kind: AiChatMessageKind | null;
  citations: { documentId: string; title: string; anchor: string | null }[];
}

/** `withholdFiles`: merged in from another customer's ticket, so its files are metadata only. */
function toWidgetThreadMessage(m: MessageDoc, withholdFiles = false): WidgetThreadMessage {
  const out = m.direction === 'out';
  return {
    id: String(m._id),
    direction: out ? 'out' : 'in',
    author: !out ? 'visitor' : m.ai ? (m.ai.kind === 'answer' ? 'ai' : 'system') : 'agent',
    text: m.text,
    attachments: m.attachments.map((a) => ({
      id: a.fileId && !withholdFiles ? String(a.fileId) : null,
      name: a.name,
      size: a.size,
      contentType: a.contentType,
      previewable: !withholdFiles && isPreviewable(a),
    })),
    createdAt: m.createdAt,
    kind: m.ai?.kind ?? null,
    citations: (m.ai?.citations ?? [])
      .slice(0, 3)
      .map((c) => ({ documentId: c.documentId, title: c.title, anchor: c.anchor })),
  };
}

function widgetState(t: TicketDoc): WidgetConversationState {
  const c = t.aiChat;
  return {
    id: String(t._id),
    status: t.status,
    createdAt: t.createdAt,
    merged: t.mergedIntoId !== null,
    answered: t.counts.outbound > 0,
    ai: c
      ? {
          state: c.state,
          turns: c.turns,
          handoverReason: c.handover?.reason ?? null,
          lastAnswerId: c.lastAnswerId ? String(c.lastAnswerId) : null,
          followUpEmail: c.followUpEmail,
          followUpEmailChanges: c.followUpEmailChanges,
          visitorVerified: c.visitorVerified,
        }
      : null,
  };
}

/** How the AI handles a visitor message (decided by the widget module, ADR-0019). */
export type WidgetAiMode =
  /** Classic human conversation (feature off, or the visitor is outside the audience). */
  | { mode: 'none' }
  /** The AI assistant answers (a job decides answer vs handover). */
  | { mode: 'answer'; visitorVerified: boolean }
  /** Hand over at once (budget, slow mode, turn cap, feature switched off mid-conversation). */
  | { mode: 'handover'; visitorVerified: boolean; handover: AiHandoverInput };

/** A handover from the AI assistant to the team. */
export interface AiHandoverInput {
  reason: AiHandoverReason;
  gate: AiChatGate;
  /** The phrase that triggered a rule (at most 60 characters). */
  matched: string | null;
  /** The visitor-facing system line (fixed copy chosen by the caller). */
  text: string;
  /** AI triage now (verified visitor, inside the widget cap) or when a member opens it. */
  triage: 'now' | 'defer';
  /** Audited as the anonymous visitor (their request or feedback) or the system. */
  by: 'visitor' | 'system';
  /** The model's last signals (intent masked), when a model turn ran. */
  summary?: TicketAiChatDoc['summary'];
}

/** States in which the AI may still act on a conversation. */
const AI_OPEN_STATES: AiChatState[] = ['ai_active', 'ai_resolved'];
/**
 * The AI holds the conversation (answering, or resolved by it and reopened to it by the next
 * visitor message): any member action on it (reply, assign, status change, take-over) takes it
 * over first, so the AI never answers again (ADR-0019).
 */
const aiHeld = (t: Pick<TicketDoc, 'aiChat'> | null | undefined): boolean =>
  t?.aiChat?.state === 'ai_active' || t?.aiChat?.state === 'ai_resolved';

/** Tags per ticket (the shared tag-list schema's cap). */
const TICKET_TAGS_MAX = 20;
/** A handover's tag swap: `ai-resolved` goes, `ai-handover` joins while under the cap. */
const handoverTags = (tags: readonly string[]): string[] => {
  const out = tags.filter((tag) => tag !== AI_RESOLVED_TAG);
  if (!out.includes(AI_HANDOVER_TAG) && out.length < TICKET_TAGS_MAX) out.push(AI_HANDOVER_TAG);
  return out;
};

class DuplicateInbound extends Error {}

const replyToken = () => randomBytes(12).toString('hex');
const aiChatNotActive = () =>
  AppError.withReason(
    409,
    'CONFLICT',
    'AI_CHAT_NOT_ACTIVE',
    'The AI assistant is not answering this conversation',
  );

/** A member replying to, assigning, changing or taking over an AI-held chat (ADR-0019). */
const takeoverInput = (): AiHandoverInput => ({
  reason: 'agent_takeover',
  gate: 'agent',
  matched: null,
  text: TAKEOVER_TEXT,
  triage: 'defer',
  by: 'system',
});
const notFound = () => AppError.notFound('Ticket not found');
const merged = () =>
  AppError.withReason(409, 'CONFLICT', 'TICKET_MERGED', 'This ticket was merged into another one');

/** Status side effects: resolved/closed timestamps; reopen detection. */
function statusPatch(t: TicketDoc, next: TicketStatus, now: Date) {
  const set: Partial<TicketDoc> = { status: next };
  const wasDone = t.status === 'resolved' || t.status === 'closed';
  const isDone = next === 'resolved' || next === 'closed';
  if (next === 'resolved' && t.status !== 'resolved') set.resolvedAt = now;
  if (next === 'closed' && t.status !== 'closed') {
    set.closedAt = now;
    if (!t.resolvedAt) set.resolvedAt = now;
  }
  if (wasDone && !isDone) {
    set.resolvedAt = null;
    set.closedAt = null;
  }
  return { set, reopened: wasDone && !isDone };
}

export interface InboundOutcome {
  status: 'accepted' | 'duplicate' | 'ignored' | 'throttled';
  ticketId?: string;
  created?: boolean;
  /** Which flood cap refused the mail (status `throttled`). */
  cap?: 'sender' | 'domain' | 'workspace_hour' | 'workspace_day';
}

/** Inbound flood caps (review M2). Mail beyond them is quarantined, not turned into tickets. */
export interface InboundLimits {
  perSenderWindow: number;
  senderWindowMs: number;
  perDomainHour: number;
  perWorkspaceHour: number;
  perWorkspaceDay: number;
}

export const DEFAULT_INBOUND_LIMITS: InboundLimits = {
  perSenderWindow: FLOOD_LIMIT,
  senderWindowMs: FLOOD_WINDOW_MS,
  perDomainHour: 60,
  perWorkspaceHour: 300,
  perWorkspaceDay: 2_000,
};

const domainOf = (address: string | undefined): string | null =>
  address?.includes('@') ? address.slice(address.lastIndexOf('@') + 1).toLowerCase() : null;

export class TicketsService {
  private readonly reputationCache = new Map<
    string,
    { value: SenderReputation; expires: number }
  >();
  private readonly countsCache = new Map<
    string,
    { value: TicketCountsResponse; expires: number }
  >();

  constructor(private readonly deps: TicketsServiceDeps) {}

  private repo(workspaceId: string): TicketsRepository {
    return ticketsRepository(this.deps.connection, workspaceId);
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  private async tx<T>(fn: (tx: OutboxTx) => Promise<T>): Promise<T> {
    await this.deps.ready?.();
    try {
      const { result } = await runOutboxTransaction(this.deps.connection, this.deps.jobs, fn, {
        now: () => this.now(),
      });
      return result;
    } catch (err) {
      if (err instanceof TransactionConflictError) {
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The workspace is busy; retry shortly');
      }
      throw err;
    }
  }

  /** Audit entries for Mongo changes are relayed to MySQL by a job enqueued in the same transaction. */
  private audit(
    tx: OutboxTx,
    workspaceId: string,
    actor: Actor,
    action: AuditAction,
    targetId: string,
    meta: Record<string, unknown> = {},
  ): void {
    const entry: AuditRecord & { id: string; createdAt: string } = {
      id: ulid(this.now().getTime()),
      createdAt: this.now().toISOString(),
      action,
      workspaceId,
      actor: actor.audit,
      target: { type: 'ticket', id: targetId },
      meta,
      ...(actor.ctx ? { request: actor.ctx.meta } : {}),
    };
    tx.enqueue({
      type: AUDIT_RECORD_JOB,
      workspaceId,
      payload: { entry },
      // Effectively unlimited (cap 10 min between tries): an audit row must not be lost because
      // MySQL was down for a few hours (review L4).
      maxAttempts: 1_000,
      ...(actor.ctx?.meta.requestId ? { requestId: actor.ctx.meta.requestId } : {}),
    });
  }

  private enqueueAll(tx: OutboxTx, jobs: readonly JobSpec[]): void {
    for (const j of jobs) tx.enqueue(j);
  }

  private async targets(workspaceId: string, priority: TicketPriority): Promise<SlaTargets | null> {
    return this.deps.sla.targetsFor(workspaceId, priority);
  }

  /** Assignees must be members who can work tickets (agent or above). */
  private async checkAssignee(workspaceId: WorkspaceId, assigneeId: string | null): Promise<void> {
    if (assigneeId === null) return;
    const role = await this.deps.workspaces.membershipRole(workspaceId, assigneeId);
    if (!role || !hasPermission(role, 'tickets.update')) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'body.assigneeId', message: 'must be a member who can work tickets' },
      ]);
    }
  }

  private requireOpenForChange(t: TicketDoc | null): TicketDoc {
    if (!t) throw notFound();
    if (t.mergedIntoId) throw merged();
    return t;
  }

  private parseId(id: string): ObjectId {
    return toObjectId(id);
  }

  // ---------------------------------------------------------------- reads

  async list(ctx: TenantContext, query: TicketListQuery): Promise<TicketListResponse> {
    if (query.assignee === 'me' && ctx.principal.kind !== 'user') {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'query.assignee', message: '`me` needs a signed-in member' },
      ]);
    }
    if (query.cursor && !decodeCursor(query.cursor)) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'query.cursor', message: 'invalid cursor' },
      ]);
    }
    const repo = this.repo(ctx.workspaceId);
    const rows = await repo.list(
      { ...query, ...(ctx.principal.kind === 'user' ? { meUserId: ctx.principal.userId } : {}) },
      query.limit + 1,
    );
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      tickets: page.map(toTicket),
      nextCursor: rows.length > query.limit && last ? repo.cursorFor(last, query.sort) : null,
    };
  }

  async get(ctx: TenantContext, ticketId: string): Promise<TicketDetailResponse> {
    const detail = await this.getForWorkspace(ctx.workspaceId, ticketId);
    if (detail.ticket.channel === 'widget')
      await this.releaseDeferredTriage(ctx.workspaceId, ticketId);
    return detail;
  }

  /**
   * An anonymous widget conversation is triaged only once a member opens it (Phase 7 review
   * H1): anonymous traffic never spends the workspace's AI quota by itself.
   */
  private async releaseDeferredTriage(workspaceId: WorkspaceId, ticketId: string): Promise<void> {
    const id = this.parseId(ticketId);
    const pre = await this.repo(workspaceId).findTicket(id);
    if (!pre?.triageDeferred || !this.deps.onCustomerMessage) return;
    await this.tx(async (tx) => {
      const r = this.repo(workspaceId);
      const claimed = await r.claimDeferredTriage(id, tx.session);
      if (!claimed) return;
      const message = await r.latestCustomerMessage(id, tx.session);
      if (!message) return;
      this.deps.onCustomerMessage?.(tx, {
        workspaceId,
        ticketId,
        messageId: String(message._id),
        created: false,
        source: 'widget',
      });
    });
  }

  /** A page of a ticket's thread (oldest first), older than `before` when given. */
  async listMessages(
    ctx: TenantContext,
    ticketId: string,
    q: { before?: string | undefined; limit: number },
  ): Promise<TicketMessagesResponse> {
    const repo = this.repo(ctx.workspaceId);
    const ticket = await repo.findTicket(this.parseId(ticketId));
    if (!ticket) throw notFound();
    let before: { createdAt: Date; id: mongoose.Types.ObjectId } | null = null;
    if (q.before) {
      const anchor = await repo.findMessageById(this.parseId(q.before));
      if (!anchor || String(anchor.ticketId) !== ticketId) throw notFound();
      before = { createdAt: anchor.createdAt, id: anchor._id };
    }
    const rows = await repo.listMessagesBefore(ticket._id, before, q.limit + 1);
    return {
      messages: rows.slice(0, q.limit).reverse().map(toMessage),
      hasMore: rows.length > q.limit,
    };
  }

  /** One message of a ticket, with full text/HTML (web: render a `message.created` event). */
  async getMessage(ctx: TenantContext, ticketId: string, messageId: string): Promise<Message> {
    const repo = this.repo(ctx.workspaceId);
    const message = await repo.findMessageById(this.parseId(messageId));
    if (!message || String(message.ticketId) !== ticketId) throw notFound();
    // A deleted ticket's messages are gone with it (the trash hides the whole conversation).
    if (!(await repo.findTicket(message.ticketId))) throw notFound();
    return toMessage(message);
  }

  /**
   * A stored attachment of a message, for download (ADR-0022). 404 unless the ticket is live (not
   * in the trash), the message is on it, the file is listed on the message and its own metadata
   * names this workspace and message.
   */
  async openAttachment(
    ctx: TenantContext,
    ticketId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<{ file: StoredFile; inline: boolean; stream: NodeJS.ReadableStream }> {
    const missing = () => AppError.notFound('Attachment not found');
    const attachments = this.deps.attachments;
    if (!attachments) throw missing();
    const repo = this.repo(ctx.workspaceId);
    const message = await repo.findMessageById(this.parseId(messageId));
    if (!message || String(message.ticketId) !== ticketId) throw missing();
    if (!(await repo.findTicket(message.ticketId))) throw missing();
    const hit = await attachments.forMessage(
      ctx.workspaceId,
      messageId,
      message.attachments,
      attachmentId,
    );
    if (!hit) throw missing();
    return { ...hit, stream: attachments.store.open(hit.file) };
  }

  /**
   * A stored file of a widget visitor's conversation (ADR-0023). 404 unless the conversation is a
   * live widget ticket, the message is on it and public (a visitor or support message, never an
   * internal note), and the file is listed on the message with its own metadata naming this
   * workspace and message. Files kept as metadata only have no id, so they never match.
   */
  async openWidgetAttachment(
    workspaceId: WorkspaceId,
    ticketId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<{ file: StoredFile; inline: boolean; stream: NodeJS.ReadableStream }> {
    const missing = () => AppError.notFound('Attachment not found');
    const attachments = this.deps.attachments;
    if (!attachments) throw missing();
    const repo = this.repo(workspaceId);
    const message = await repo.findMessageById(this.parseId(messageId));
    if (!message || String(message.ticketId) !== ticketId) throw missing();
    if (message.direction !== 'in' && message.direction !== 'out') throw missing();
    const ticket = await repo.findTicket(message.ticketId);
    if (ticket?.channel !== 'widget') throw missing();
    // Merged in from another ticket: only files of this visitor's own customer (ADR-0023).
    if ((await this.foreignOrigins(repo, ticket, [message])).size > 0) throw missing();
    const hit = await attachments.forMessage(
      workspaceId,
      messageId,
      message.attachments,
      attachmentId,
    );
    if (!hit) throw missing();
    return { ...hit, stream: attachments.store.open(hit.file) };
  }

  /** Lenient store of a message's files (mail): metadata only when content storage is off. */
  private async storeAttachments(
    workspaceId: WorkspaceId,
    ticketId: mongoose.Types.ObjectId,
    messageId: mongoose.Types.ObjectId,
    files: readonly OfferedFile[],
  ): Promise<StoredBatch> {
    const attachments = this.deps.attachments;
    if (!attachments) {
      return {
        attachments: files.map((f) => ({
          name: f.name,
          size: f.size,
          contentType: f.contentType,
          sha256: f.sha256,
          fileId: null,
          note: null,
        })),
        written: [],
      };
    }
    return attachments.storeAll(workspaceId, ticketId, messageId, files, 'lenient');
  }

  /**
   * Inbox badge counts (status, mine, unassigned, saved views). Cached per workspace and caller
   * for COUNTS_TTL_MS, so a badge refreshed on every event stays cheap; index-backed counts.
   */
  async counts(
    ctx: TenantContext,
    views: readonly { id: string; filters: Record<string, string> }[],
  ): Promise<TicketCountsResponse> {
    const ws = ctx.workspaceId;
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const key = `${ws}:${userId ?? '-'}:${views.map((v) => `${v.id}@${JSON.stringify(v.filters)}`).join('|')}`;
    const now = Date.now();
    const hit = this.countsCache.get(key);
    if (hit && hit.expires > now) return hit.value;
    const repo = this.repo(ws);
    const active: TicketStatus[] = ['open', 'pending'];
    const [byStatus, mine, unassigned, ai] = await Promise.all([
      repo.countByStatus(),
      userId ? repo.countTickets({ status: active, assigneeId: userId }) : Promise.resolve(0),
      repo.countTickets({ status: active, assigneeId: null }),
      repo.countAi(),
    ]);
    const viewCounts: Record<string, number> = {};
    for (const v of views) {
      const q = ticketListQuerySchema.safeParse(v.filters);
      if (!q.success) continue;
      viewCounts[v.id] = await repo.countMatching({
        ...q.data,
        ...(userId ? { meUserId: userId } : {}),
      });
    }
    const value: TicketCountsResponse = {
      status: { open: 0, pending: 0, resolved: 0, closed: 0, ...byStatus },
      mine,
      unassigned,
      ai,
      views: viewCounts,
      countedAt: new Date(now).toISOString(),
    };
    if (this.countsCache.size > 1_000) this.countsCache.clear();
    this.countsCache.set(key, { value, expires: now + COUNTS_TTL_MS });
    return value;
  }

  /** Ticket and thread for background work in the workspace's tenant scope (AI jobs). */
  async getForWorkspace(workspaceId: string, ticketId: string): Promise<TicketDetailResponse> {
    const repo = this.repo(workspaceId);
    const ticket = await repo.findTicket(ticketId);
    if (!ticket) throw notFound();
    const messages = await repo.listMessages(ticket._id, THREAD_LIMIT + 1);
    return {
      ticket: toTicket(ticket),
      messages: messages.slice(0, THREAD_LIMIT).map(toMessage),
      hasMoreMessages: messages.length > THREAD_LIMIT,
    };
  }

  // ---------------------------------------------------------------- create

  async create(ctx: TenantContext, input: CreateTicketRequest): Promise<Ticket> {
    await this.checkAssignee(ctx.workspaceId, input.assigneeId);
    const actor = actorFromContext(ctx);
    const targets = await this.targets(ctx.workspaceId, input.priority);
    const ws = ctx.workspaceId;
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const now = this.now();
      const customer = await repo.upsertCustomer(
        input.customer.email,
        input.customer.name ?? null,
        now,
        true,
        tx.session,
      );
      const sla = initialSla(targets, now);
      const base = { sla, status: 'open' as const, firstResponseAt: null, createdAt: now };
      const ticket = await repo.insertTicket(
        {
          number: await repo.nextTicketNumber(tx.session),
          subject: input.subject,
          status: 'open',
          priority: input.priority,
          category: null,
          sentiment: null,
          aiStatus: null,
          channel: 'api',
          channelId: null,
          customer: { id: customer._id, email: customer.email, name: customer.name },
          assigneeId: input.assigneeId,
          tags: input.tags,
          sla,
          ...slaSummary(base),
          firstResponseAt: null,
          resolvedAt: null,
          closedAt: null,
          lastMessageAt: now,
          counts: { inbound: 1, outbound: 0, notes: 0 },
          mergedIntoId: null,
          replyToken: replyToken(),
          unverifiedSender: false,
          createdAt: now,
          updatedAt: now,
        },
        tx.session,
      );
      const message = await repo.insertMessage(
        {
          ticketId: ticket._id,
          direction: 'in',
          authorType: 'customer',
          authorId: String(customer._id),
          text: input.text,
          htmlSanitized: null,
          email: null,
          attachments: [],
          attachmentsOmitted: 0,
          delivery: null,
          createdAt: now,
        },
        tx.session,
      );
      const dto = toTicket(ticket);
      tx.emit('ticket.created', { ticket: dto }, actor.sse);
      tx.emit(
        'message.created',
        { ticketId: dto.id, message: toMessageSummary(message) },
        actor.sse,
      );
      this.enqueueAll(tx, slaJobs(ws, dto.id, base));
      this.audit(tx, ws, actor, 'ticket.created', dto.id, { number: ticket.number, source: 'api' });
      this.deps.onCustomerMessage?.(tx, {
        workspaceId: ws,
        ticketId: dto.id,
        messageId: String(message._id),
        created: true,
      });
      return dto;
    });
  }

  // ---------------------------------------------------------------- update

  async update(ctx: TenantContext, ticketId: string, input: UpdateTicketRequest): Promise<Ticket> {
    const actor = actorFromContext(ctx);
    const ws = ctx.workspaceId;
    const id = this.parseId(ticketId);
    const current = this.requireOpenForChange(await this.repo(ws).findTicket(id));
    const targets =
      input.priority && input.priority !== current.priority
        ? await this.targets(ws, input.priority)
        : undefined;
    const needsTargetsForReopen = input.status !== undefined;
    const reopenTargets = needsTargetsForReopen
      ? (targets ?? (await this.targets(ws, input.priority ?? current.priority)))
      : null;
    const subject = input.subject === undefined ? undefined : maskPaymentCards(input.subject).text;
    // Any change by a member to a chat the AI holds takes it over first (SLA from the current
    // priority). Targets are read whenever the AI holds it at the pre-read: the transaction
    // decides on the fresh state, and the SLA must start either way (review L-3).
    const takeoverTargets = aiHeld(current) ? await this.targets(ws, current.priority) : null;
    const changesSomething = (t: TicketDoc): boolean =>
      (subject !== undefined && subject !== t.subject) ||
      (input.category !== undefined && input.category !== t.category) ||
      (input.tags !== undefined && JSON.stringify(input.tags) !== JSON.stringify(t.tags)) ||
      (input.status !== undefined && input.status !== t.status) ||
      (input.priority !== undefined && input.priority !== t.priority);

    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      let t = this.requireOpenForChange(await repo.findTicket(id, tx.session));
      const now = this.now();
      const changes: string[] = [];
      let tookOver = false;
      if (aiHeld(t) && changesSomething(t)) {
        const taken = await this.applyHandover(
          tx,
          ws,
          t,
          takeoverInput(),
          takeoverTargets,
          now,
          actor,
        );
        if (taken) {
          t = taken;
          tookOver = true;
        }
      }
      const set: Partial<TicketDoc> = {};
      if (subject !== undefined && subject !== t.subject) {
        set.subject = subject;
        changes.push('subject');
      }
      if (input.category !== undefined && input.category !== t.category) {
        set.category = input.category;
        changes.push('category');
      }
      // A takeover swaps the AI tags; the client sent its full list from before, so the same
      // swap applies to it or the edit would put `ai-resolved` back and drop `ai-handover`.
      const tags = input.tags && tookOver ? handoverTags(input.tags) : input.tags;
      if (tags !== undefined && JSON.stringify(tags) !== JSON.stringify(t.tags)) {
        set.tags = tags;
        changes.push('tags');
      }
      let sla = t.sla;
      let status = t.status;
      if (input.status !== undefined && input.status !== t.status) {
        const patch = statusPatch(t, input.status, now);
        Object.assign(set, patch.set);
        status = input.status;
        if (patch.reopened) sla = reopenSla(sla, reopenTargets, now);
        changes.push('status');
      }
      const priority = input.priority ?? t.priority;
      if (input.priority !== undefined && input.priority !== t.priority) {
        set.priority = input.priority;
        sla = retargetSla(
          {
            sla,
            status,
            firstResponseAt: t.firstResponseAt,
            createdAt: t.createdAt,
            slaStartedAt: t.slaStartedAt,
          },
          targets ?? null,
        );
        changes.push('priority');
      }
      if (changes.length === 0) {
        if (tookOver) {
          this.audit(tx, ws, actor, 'ticket.updated', String(t._id), { changes: ['aiChat'] });
        }
        return toTicket(t);
      }
      const state = {
        sla,
        status,
        firstResponseAt: t.firstResponseAt,
        createdAt: t.createdAt,
        slaStartedAt: t.slaStartedAt,
      };
      const updated = await repo.updateTicket(
        t._id,
        { $set: { ...set, sla, ...slaSummary(state), updatedAt: now } },
        tx.session,
      );
      if (!updated) throw notFound();
      const dto = toTicket(updated);
      tx.emit('ticket.updated', { ticket: dto, changes }, actor.sse);
      if (changes.includes('status') || changes.includes('priority')) {
        this.enqueueAll(tx, slaJobs(ws, dto.id, state));
      }
      this.audit(tx, ws, actor, 'ticket.updated', dto.id, {
        changes,
        ...(changes.includes('status') ? { from: t.status, to: status } : {}),
        ...(changes.includes('priority') ? { priority } : {}),
      });
      return dto;
    });
  }

  async assign(ctx: TenantContext, ticketId: string, assigneeId: string | null): Promise<Ticket> {
    await this.checkAssignee(ctx.workspaceId, assigneeId);
    const actor = actorFromContext(ctx);
    const ws = ctx.workspaceId;
    const id = this.parseId(ticketId);
    // Assigning a chat the AI holds to a member takes it over (ADR-0019).
    const pre = await this.repo(ws).findTicket(id);
    const takeoverTargets =
      assigneeId !== null && aiHeld(pre) && pre ? await this.targets(ws, pre.priority) : null;
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      let t = this.requireOpenForChange(await repo.findTicket(id, tx.session));
      if (t.assigneeId === assigneeId && !(assigneeId !== null && aiHeld(t))) return toTicket(t);
      if (assigneeId !== null && aiHeld(t)) {
        t =
          (await this.applyHandover(
            tx,
            ws,
            t,
            takeoverInput(),
            takeoverTargets,
            this.now(),
            actor,
          )) ?? t;
      }
      const updated = await repo.updateTicket(
        t._id,
        { $set: { assigneeId, updatedAt: this.now() } },
        tx.session,
      );
      if (!updated) throw notFound();
      const dto = toTicket(updated);
      tx.emit('ticket.updated', { ticket: dto, changes: ['assigneeId'] }, actor.sse);
      this.audit(tx, ws, actor, 'ticket.assigned', dto.id, { from: t.assigneeId, to: assigneeId });
      return dto;
    });
  }

  // ---------------------------------------------------------------- messages

  async reply(
    ctx: TenantContext,
    ticketId: string,
    input: ReplyRequest & { htmlSanitized: string | null },
  ): Promise<MessageResult> {
    const actor = actorFromContext(ctx);
    const ws = ctx.workspaceId;
    const id = this.parseId(ticketId);
    const pre = this.requireOpenForChange(await this.repo(ws).findTicket(id));
    // Widget conversations are answered in the widget (Phase 7): no mail leaves the platform.
    const viaWidget = pre.channel === 'widget';
    // Outbound mail leaves through the platform's address: only verified people may send it
    // (review H2). A member needs a verified email; an API key needs a verified owner.
    const verified =
      viaWidget ||
      (ctx.principal.kind === 'user'
        ? ctx.principal.emailVerified
        : (await this.deps.workspaces.outboundProfile(ws))?.verifiedOwner === true);
    if (!verified) {
      throw AppError.forbidden(
        'Verify your email address before emailing customers',
        'EMAIL_NOT_VERIFIED',
      );
    }
    const reopenTargets =
      pre.status === 'resolved' || pre.status === 'closed' || aiHeld(pre)
        ? await this.targets(ws, pre.priority)
        : null;
    const fromAddress = addressOf(this.deps.mailFrom);
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      let t = this.requireOpenForChange(await repo.findTicket(id, tx.session));
      const now = this.now();
      // A member replying to a chat the AI holds takes it over first (ADR-0019): the AI stops,
      // the SLA starts now and this reply is the first (human) response.
      if (aiHeld(t)) {
        t = (await this.applyHandover(tx, ws, t, takeoverInput(), reopenTargets, now, actor)) ?? t;
      }
      const thread = await repo.threadEmailIds(t._id, tx.session);
      const messageObjectId = new mongoose.Types.ObjectId();
      const emailMessageId = `${ulid(now.getTime()).toLowerCase()}@${this.deps.messageIdDomain}`;
      const subject = /^re:/i.test(t.subject) ? t.subject : `Re: ${t.subject}`;
      const message = await repo.insertMessage(
        {
          _id: messageObjectId,
          ticketId: t._id,
          direction: 'out',
          authorType: actor.userId ? 'agent' : 'system',
          authorId: actor.userId ?? (ctx.principal.kind === 'apiKey' ? ctx.principal.keyId : null),
          text: input.text,
          htmlSanitized: input.htmlSanitized,
          email: viaWidget
            ? null
            : {
                messageId: emailMessageId,
                inReplyTo: thread.lastInbound,
                references: thread.references,
                from: fromAddress,
                to: [t.customer.email],
                cc: [],
                subject: `${subject} [#${String(t.number)}]`,
              },
          attachments: [],
          attachmentsOmitted: 0,
          // A widget reply is delivered when it commits: the visitor's stream picks it up.
          delivery: viaWidget
            ? { status: 'sent', attempts: 0, lastError: null, sentAt: now }
            : { status: 'queued', attempts: 0, lastError: null, sentAt: null },
          createdAt: now,
        },
        tx.session,
      );
      const patch = statusPatch(t, input.status, now);
      let sla = t.sla;
      if (patch.reopened) sla = reopenSla(sla, reopenTargets, now);
      const changes = ['lastMessageAt'];
      if (input.status !== t.status) changes.push('status');
      const firstResponseAt = t.firstResponseAt ?? now;
      if (!t.firstResponseAt) changes.push('firstResponseAt');
      const state = { sla, status: input.status, firstResponseAt, createdAt: t.createdAt };
      const updated = await repo.updateTicket(
        t._id,
        {
          $set: {
            ...patch.set,
            sla,
            ...slaSummary(state),
            firstResponseAt,
            lastMessageAt: now,
            updatedAt: now,
          },
          $inc: { 'counts.outbound': 1 },
        },
        tx.session,
      );
      if (!updated) throw notFound();
      if (!viaWidget) {
        tx.enqueue({
          type: MAIL_SEND_JOB,
          workspaceId: ws,
          payload: { messageId: String(messageObjectId) },
          idempotencyKey: `mail:${String(messageObjectId)}`,
          maxAttempts: this.deps.mailMaxAttempts,
          ...(ctx.meta.requestId ? { requestId: ctx.meta.requestId } : {}),
        });
      }
      if (patch.reopened) this.enqueueAll(tx, slaJobs(ws, String(t._id), state));
      const result = { message: toMessage(message), ticket: toTicket(updated) };
      tx.emit(
        'message.created',
        { ticketId: result.ticket.id, message: toMessageSummary(message) },
        actor.sse,
      );
      tx.emit('ticket.updated', { ticket: result.ticket, changes }, actor.sse);
      this.audit(tx, ws, actor, 'ticket.replied', result.ticket.id, {
        messageId: result.message.id,
        status: input.status,
      });
      return result;
    });
  }

  async note(ctx: TenantContext, ticketId: string, input: NoteRequest): Promise<MessageResult> {
    const actor = actorFromContext(ctx);
    const ws = ctx.workspaceId;
    const id = this.parseId(ticketId);
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const t = this.requireOpenForChange(await repo.findTicket(id, tx.session));
      const now = this.now();
      const message = await repo.insertMessage(
        {
          ticketId: t._id,
          direction: 'internal',
          authorType: actor.userId ? 'agent' : 'system',
          authorId: actor.userId ?? (ctx.principal.kind === 'apiKey' ? ctx.principal.keyId : null),
          text: input.text,
          htmlSanitized: null,
          email: null,
          attachments: [],
          attachmentsOmitted: 0,
          delivery: null,
          createdAt: now,
        },
        tx.session,
      );
      const updated = await repo.updateTicket(
        t._id,
        { $set: { updatedAt: now }, $inc: { 'counts.notes': 1 } },
        tx.session,
      );
      if (!updated) throw notFound();
      const result = { message: toMessage(message), ticket: toTicket(updated) };
      tx.emit(
        'message.created',
        { ticketId: result.ticket.id, message: toMessageSummary(message) },
        actor.sse,
      );
      this.audit(tx, ws, actor, 'ticket.note_added', result.ticket.id, {
        messageId: result.message.id,
      });
      return result;
    });
  }

  async retryDelivery(
    ctx: TenantContext,
    ticketId: string,
    messageId: string,
  ): Promise<MessageResult> {
    const actor = actorFromContext(ctx);
    const ws = ctx.workspaceId;
    const tid = this.parseId(ticketId);
    const mid = this.parseId(messageId);
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const t = await repo.findTicket(tid, tx.session);
      if (!t) throw notFound();
      const m = await repo.findMessage(tid, mid, tx.session);
      if (!m) throw AppError.notFound('Message not found');
      if (m.direction !== 'out' || m.delivery?.status !== 'failed') {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'DELIVERY_NOT_FAILED',
          'Only a failed reply can be retried',
        );
      }
      const updated = await repo.updateMessage(
        mid,
        { $set: { 'delivery.status': 'queued', 'delivery.lastError': null } },
        tx.session,
      );
      if (!updated?.delivery) throw AppError.notFound('Message not found');
      const key = `mail:${messageId}`;
      const requeued = await this.deps.jobs.requeue(key, ws, tx.session);
      if (!requeued) {
        tx.enqueue({
          type: MAIL_SEND_JOB,
          workspaceId: ws,
          payload: { messageId },
          idempotencyKey: key,
          maxAttempts: this.deps.mailMaxAttempts,
        });
      }
      const result = { message: toMessage(updated), ticket: toTicket(t) };
      tx.emit(
        'message.updated',
        {
          ticketId,
          messageId,
          delivery: result.message.delivery ?? {
            status: 'queued',
            attempts: 0,
            lastError: null,
            sentAt: null,
          },
        },
        actor.sse,
      );
      this.audit(tx, ws, actor, 'ticket.delivery_retried', ticketId, { messageId });
      return result;
    });
  }

  // ---------------------------------------------------------------- merge

  async merge(ctx: TenantContext, targetId: string, input: MergeTicketsRequest): Promise<Ticket> {
    const actor = actorFromContext(ctx);
    const ws = ctx.workspaceId;
    const target = this.parseId(targetId);
    if (input.sourceTicketIds.includes(targetId)) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'MERGE_NOT_ALLOWED',
        'A ticket cannot be merged into itself',
      );
    }
    const sourceIds = input.sourceTicketIds.map((s) => this.parseId(s));
    // Merging is a member action: a chat the AI holds, on either side, is taken over first, so
    // no AI state outlives the merge (re-review M1). SLA targets per priority, read up front.
    const pre = await this.repo(ws).findTickets([target, ...sourceIds]);
    const takeoverTargets = new Map<TicketPriority, SlaTargets | null>();
    for (const p of new Set(pre.filter((x) => aiHeld(x)).map((x) => x.priority))) {
      takeoverTargets.set(p, await this.targets(ws, p));
    }
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      let t = this.requireOpenForChange(await repo.findTicket(target, tx.session));
      if (t.status === 'closed') {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'MERGE_NOT_ALLOWED',
          'Reopen the ticket before merging into it',
        );
      }
      const found = await repo.findTickets(sourceIds, tx.session);
      if (found.length !== sourceIds.length) throw notFound();
      if (found.some((s) => s.mergedIntoId)) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'MERGE_NOT_ALLOWED',
          'A ticket was already merged',
        );
      }
      const now = this.now();
      const takeOver = async (x: TicketDoc): Promise<TicketDoc> =>
        aiHeld(x)
          ? ((await this.applyHandover(
              tx,
              ws,
              x,
              takeoverInput(),
              takeoverTargets.get(x.priority) ?? null,
              now,
              actor,
            )) ?? x)
          : x;
      t = await takeOver(t);
      // The takeover line is written before the messages move, so it travels with them.
      const sources: TicketDoc[] = [];
      for (const x of found) sources.push(await takeOver(x));
      await repo.moveMessages(sourceIds, t._id, tx.session);
      // Files follow their messages (a later purge of a source must not find them by ticket).
      await this.deps.attachments?.store.retarget(
        ws,
        sourceIds.map((s) => String(s)),
        String(t._id),
        tx.session,
      );
      const numbers = sources.map((s) => s.number).sort((a, b) => a - b);
      const note = await repo.insertMessage(
        {
          ticketId: t._id,
          direction: 'internal',
          authorType: 'system',
          authorId: actor.userId,
          text: `Merged ${numbers.map((n) => `#${String(n)}`).join(', ')} into this ticket.`,
          htmlSanitized: null,
          email: null,
          attachments: [],
          attachmentsOmitted: 0,
          delivery: null,
          createdAt: now,
        },
        tx.session,
      );
      const tags = [...new Set([...t.tags, ...sources.flatMap((s) => s.tags)])].slice(0, 20);
      const lastMessageAt = new Date(
        Math.max(t.lastMessageAt.getTime(), ...sources.map((s) => s.lastMessageAt.getTime())),
      );
      const updated = await repo.updateTicket(
        t._id,
        {
          $set: { tags, lastMessageAt, updatedAt: now },
          $inc: {
            'counts.inbound': sources.reduce((n, s) => n + s.counts.inbound, 0),
            'counts.outbound': sources.reduce((n, s) => n + s.counts.outbound, 0),
            'counts.notes': sources.reduce((n, s) => n + s.counts.notes, 0) + 1,
          },
        },
        tx.session,
      );
      if (!updated) throw notFound();
      const sourceDtos: Ticket[] = [];
      for (const s of sources) {
        const closed = await repo.updateTicket(
          s._id,
          {
            $set: {
              status: 'closed',
              closedAt: now,
              resolvedAt: s.resolvedAt ?? now,
              mergedIntoId: t._id,
              slaDueAt: null,
              counts: { inbound: 0, outbound: 0, notes: 0 },
              updatedAt: now,
            },
          },
          tx.session,
        );
        if (closed) sourceDtos.push(toTicket(closed));
      }
      const dto = toTicket(updated);
      tx.emit(
        'ticket.merged',
        { targetId: dto.id, sourceIds: sourceDtos.map((s) => s.id) },
        actor.sse,
      );
      tx.emit('message.created', { ticketId: dto.id, message: toMessageSummary(note) }, actor.sse);
      tx.emit(
        'ticket.updated',
        { ticket: dto, changes: ['tags', 'counts', 'lastMessageAt'] },
        actor.sse,
      );
      for (const s of sourceDtos) {
        tx.emit('ticket.updated', { ticket: s, changes: ['status', 'mergedIntoId'] }, actor.sse);
      }
      this.audit(tx, ws, actor, 'ticket.merged', dto.id, {
        sources: sourceDtos.map((s) => s.id),
        numbers,
      });
      return dto;
    });
  }

  // ---------------------------------------------------------------- bulk

  async bulk(ctx: TenantContext, input: BulkTicketsRequest): Promise<BulkTicketsResponse> {
    const action = input.action;
    if (action.type === 'assign') {
      if (!ctx.role || !hasPermission(ctx.role, 'tickets.assign')) throw AppError.forbidden();
      await this.checkAssignee(ctx.workspaceId, action.assigneeId);
    }
    const actor = actorFromContext(ctx);
    const ws = ctx.workspaceId;
    const ids = input.ticketIds.map((s) => this.parseId(s));
    const priorityTargets =
      action.type === 'priority' ? await this.targets(ws, action.priority) : null;
    const reopenTargets = new Map<TicketPriority, SlaTargets | null>();
    // Any bulk action that changes an AI-held chat takes it over first (ADR-0019: any member
    // action); unassigning is no hand-off to a person, so it does not.
    const wouldChange = (t: TicketDoc): boolean => {
      switch (action.type) {
        case 'status':
          return t.status !== action.status;
        case 'priority':
          return t.priority !== action.priority;
        case 'assign':
          return action.assigneeId !== null;
        case 'addTags':
          return t.tags.length < TICKET_TAGS_MAX && action.tags.some((x) => !t.tags.includes(x));
        case 'removeTags':
          return action.tags.some((x) => t.tags.includes(x));
      }
    };
    const takesOver = (t: TicketDoc) => aiHeld(t) && wouldChange(t);
    for (const p of ['low', 'normal', 'high', 'urgent'] as const) {
      reopenTargets.set(p, await this.targets(ws, p));
    }
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const found = new Map(
        (await repo.findTickets(ids, tx.session)).map((t) => [String(t._id), t]),
      );
      const now = this.now();
      const results: BulkTicketsResponse['results'] = [];
      const updatedIds: string[] = [];
      for (const id of input.ticketIds) {
        let t = found.get(id);
        if (!t) {
          results.push({ id, outcome: 'not_found', ticket: null });
          continue;
        }
        // Optimistic concurrency (web team): a ticket changed since the client saw it is left
        // alone, so an Undo never overwrites a colleague's change.
        const expected = input.expectedUpdatedAt?.[id];
        if (expected !== undefined && t.updatedAt.getTime() !== Date.parse(expected)) {
          results.push({ id, outcome: 'conflict', ticket: toTicket(t) });
          continue;
        }
        if (t.mergedIntoId) {
          results.push({ id, outcome: 'unchanged', ticket: toTicket(t) });
          continue;
        }
        let tookOver = false;
        if (takesOver(t)) {
          const taken = await this.applyHandover(
            tx,
            ws,
            t,
            takeoverInput(),
            reopenTargets.get(t.priority) ?? null,
            now,
            actor,
          );
          if (taken) {
            t = taken;
            tookOver = true;
          }
        }
        let update: UpdateQuery<TicketDoc> | null = null;
        let changes: string[] = [];
        let state = {
          sla: t.sla,
          status: t.status,
          firstResponseAt: t.firstResponseAt,
          createdAt: t.createdAt,
          slaStartedAt: t.slaStartedAt,
        };
        switch (action.type) {
          case 'status': {
            if (t.status === action.status) break;
            const patch = statusPatch(t, action.status, now);
            const sla = patch.reopened
              ? reopenSla(t.sla, reopenTargets.get(t.priority) ?? null, now)
              : t.sla;
            state = { ...state, sla, status: action.status };
            update = { $set: { ...patch.set, sla, ...slaSummary(state), updatedAt: now } };
            changes = ['status'];
            break;
          }
          case 'priority': {
            if (t.priority === action.priority) break;
            const sla = retargetSla(state, priorityTargets);
            state = { ...state, sla };
            update = {
              $set: { priority: action.priority, sla, ...slaSummary(state), updatedAt: now },
            };
            changes = ['priority'];
            break;
          }
          case 'assign':
            if (t.assigneeId === action.assigneeId) break;
            update = { $set: { assigneeId: action.assigneeId, updatedAt: now } };
            changes = ['assigneeId'];
            break;
          case 'addTags': {
            const tags = [...new Set([...t.tags, ...action.tags])].slice(0, TICKET_TAGS_MAX);
            if (tags.length === t.tags.length) break;
            update = { $set: { tags, updatedAt: now } };
            changes = ['tags'];
            break;
          }
          case 'removeTags': {
            const tags = t.tags.filter((x) => !action.tags.includes(x));
            if (tags.length === t.tags.length) break;
            update = { $set: { tags, updatedAt: now } };
            changes = ['tags'];
            break;
          }
        }
        if (!update) {
          results.push({ id, outcome: tookOver ? 'updated' : 'unchanged', ticket: toTicket(t) });
          if (tookOver) updatedIds.push(id);
          continue;
        }
        const updated = await repo.updateTicket(t._id, update, tx.session);
        if (!updated) {
          results.push({ id, outcome: 'not_found', ticket: null });
          continue;
        }
        if (action.type === 'status' || action.type === 'priority') {
          this.enqueueAll(tx, slaJobs(ws, id, state));
        }
        const mapped = toTicket(updated);
        tx.emit('ticket.updated', { ticket: mapped, changes }, actor.sse);
        results.push({ id, outcome: 'updated', ticket: mapped });
        updatedIds.push(id);
      }
      if (updatedIds.length > 0) {
        this.audit(tx, ws, actor, 'ticket.bulk_updated', updatedIds[0] ?? '', {
          action: action.type,
          ticketIds: updatedIds,
        });
      }
      return { results };
    });
  }

  // ---------------------------------------------------------------- AI triage (job, Phase 5)

  /**
   * Writes AI triage results (or the AI status) onto a ticket as the system, in one outbox
   * transaction with the caller's own writes (`extra`, e.g. the triage record and its event).
   * A priority change retargets the SLA like a manual change. Merged tickets are left alone.
   */
  async applyAiTriage(
    workspaceId: WorkspaceId,
    ticketId: string,
    patch: AiTicketPatch,
    extra?: (tx: OutboxTx, ticket: Ticket) => Promise<void>,
  ): Promise<Ticket | null> {
    const id = this.parseId(ticketId);
    const pre = await this.repo(workspaceId).findTicket(id);
    if (!pre || pre.mergedIntoId) return null;
    const targets =
      patch.priority && patch.priority !== pre.priority
        ? await this.targets(workspaceId, patch.priority)
        : undefined;
    return this.tx(async (tx) => {
      const repo = this.repo(workspaceId);
      const t = await repo.findTicket(id, tx.session);
      if (!t || t.mergedIntoId) return null;
      const now = this.now();
      const changes: string[] = [];
      const set: Partial<TicketDoc> = {};
      if (patch.aiStatus !== t.aiStatus) {
        set.aiStatus = patch.aiStatus;
        changes.push('aiStatus');
      }
      if (patch.category !== undefined && patch.category !== t.category) {
        set.category = patch.category;
        changes.push('category');
      }
      if (patch.sentiment !== undefined && patch.sentiment !== t.sentiment) {
        set.sentiment = patch.sentiment;
        changes.push('sentiment');
      }
      let sla = t.sla;
      const state = {
        sla,
        status: t.status,
        firstResponseAt: t.firstResponseAt,
        createdAt: t.createdAt,
        slaStartedAt: t.slaStartedAt,
      };
      if (patch.priority !== undefined && patch.priority !== t.priority) {
        set.priority = patch.priority;
        sla = retargetSla(state, targets ?? null);
        changes.push('priority');
      }
      let dto = toTicket(t);
      if (changes.length > 0) {
        const next = { ...state, sla };
        const updated = await repo.updateTicket(
          t._id,
          { $set: { ...set, sla, ...slaSummary(next), updatedAt: now } },
          tx.session,
        );
        if (!updated) return null;
        dto = toTicket(updated);
        tx.emit('ticket.updated', { ticket: dto, changes }, SYSTEM_ACTOR);
        if (changes.includes('priority')) this.enqueueAll(tx, slaJobs(workspaceId, dto.id, next));
        const labelled = changes.filter((c) => c !== 'aiStatus');
        if (labelled.length > 0) {
          this.audit(tx, workspaceId, SYSTEM, 'ticket.updated', dto.id, {
            changes: labelled,
            source: 'ai_triage',
            ...(changes.includes('priority') ? { priority: patch.priority } : {}),
          });
        }
      }
      if (extra) await extra(tx, dto);
      return dto;
    });
  }

  // ---------------------------------------------------------------- SLA breach (job)

  /** Records a breach if the deadline still applies; returns a later time to re-check, if any. */
  async checkSlaBreach(
    workspaceId: WorkspaceId,
    ticketId: string,
    kind: 'first_response' | 'resolution',
    dueAtIso: string,
  ): Promise<{ recheckAt?: Date }> {
    const dueAt = new Date(dueAtIso);
    if (this.now().getTime() < dueAt.getTime()) return { recheckAt: dueAt };
    await this.tx(async (tx) => {
      const repo = this.repo(workspaceId);
      const t = await repo.findTicket(ticketId, tx.session);
      if (!t || t.mergedIntoId) return;
      const field = kind === 'first_response' ? 'firstResponse' : 'resolution';
      const due = t.sla[`${field}DueAt`];
      if (due?.getTime() !== dueAt.getTime() || t.sla[`${field}BreachedAt`]) return;
      const state = {
        sla: t.sla,
        status: t.status,
        firstResponseAt: t.firstResponseAt,
        createdAt: t.createdAt,
      };
      const stillRunning = pendingDeadlines(state).some(
        (d) => d.kind === kind && d.dueAt.getTime() === dueAt.getTime(),
      );
      if (!stillRunning) return;
      const sla = { ...t.sla, [`${field}BreachedAt`]: dueAt };
      const updated = await repo.updateTicket(
        t._id,
        { $set: { sla, ...slaSummary({ ...state, sla }), updatedAt: this.now() } },
        tx.session,
      );
      if (!updated) return;
      const dto = toTicket(updated);
      tx.emit(
        'sla.breached',
        { ticketId: dto.id, number: dto.number, kind, dueAt: dueAtIso },
        SYSTEM_ACTOR,
      );
      tx.emit('ticket.updated', { ticket: dto, changes: ['sla'] }, SYSTEM_ACTOR);
      this.audit(tx, workspaceId, SYSTEM, 'ticket.sla_breached', dto.id, { kind, dueAt: dueAtIso });
    });
    return {};
  }

  // ---------------------------------------------------------------- outbound delivery (job)

  /**
   * The conversation's Message-IDs and reply token, for platform mail about a ticket that must
   * thread like a reply (the CSAT survey): null when the ticket does not exist.
   */
  async mailThreadIds(
    workspaceId: WorkspaceId,
    ticketId: string,
  ): Promise<{
    channelId: string | null;
    replyToken: string;
    references: string[];
    lastInbound: string | null;
  } | null> {
    const repo = this.repo(workspaceId);
    const t = await repo.findTicket(this.parseId(ticketId));
    if (!t) return null;
    const thread = await repo.threadEmailIds(t._id);
    return { channelId: t.channelId, replyToken: t.replyToken, ...thread };
  }

  async loadForDelivery(
    workspaceId: WorkspaceId,
    messageId: string,
  ): Promise<{
    message: MessageDoc;
    ticket: TicketDoc;
    /** The customer has written to this workspace (else the reply is unsolicited, H2). */
    customerContacted: boolean;
    workspaceCreatedAt: Date | null;
    /** Charged for the reply: the agent, or the creator of the API key that sent it (RH1). */
    senderUserId: string | null;
    /** The account owning the workspace (per-account reply cap, RH1). */
    accountId: string | null;
    /** Reputation for the reply floor and the account cap (final check FC-M1). */
    reputation: SenderReputation;
  } | null> {
    const repo = this.repo(workspaceId);
    const message = await repo.findMessageById(this.parseId(messageId));
    if (message?.direction !== 'out' || !message.email) return null;
    const ticket = await repo.findTicket(message.ticketId);
    if (!ticket) return null;
    const customer = await repo.findCustomerByEmail(ticket.customer.email);
    const profile = await this.deps.workspaces.outboundProfile(workspaceId);
    const senderUserId =
      message.authorType === 'agent'
        ? message.authorId
        : message.authorId
          ? ((await this.deps.workspaces.apiKeyCreator(workspaceId, message.authorId)) ??
            profile?.ownerUserId ??
            null)
          : null;
    return {
      message,
      ticket,
      // Only mail from an authenticated sender makes a customer "contacted" (RH1).
      customerContacted: Boolean(customer?.firstInboundAt),
      workspaceCreatedAt: profile?.createdAt ?? null,
      senderUserId,
      accountId: profile?.ownerUserId ?? null,
      reputation: await this.reputation(workspaceId, profile),
    };
  }

  /**
   * Sending reputation of a workspace (FC-M1), cached 10 minutes: established (7+ days, verified
   * owner), the owning account's age, customers who wrote in with authenticated mail in the last
   * 30 days, and the failed share of its outbound mail.
   */
  private async reputation(
    workspaceId: WorkspaceId,
    profile:
      | {
          createdAt: Date;
          verifiedOwner: boolean;
          ownerCreatedAt?: Date | null;
          ownerEmail?: string | null;
        }
      | undefined,
  ): Promise<SenderReputation> {
    const nowMs = this.now().getTime();
    const hit = this.reputationCache.get(workspaceId);
    if (hit && hit.expires > nowMs) return hit.value;
    const since = new Date(nowMs - 30 * 86_400_000);
    const ownDomain = profile?.ownerEmail?.split('@')[1]?.toLowerCase() ?? null;
    const stats = await this.repo(workspaceId).senderStats(since, ownDomain);
    const value: SenderReputation = {
      established:
        profile !== undefined &&
        profile.verifiedOwner &&
        nowMs - profile.createdAt.getTime() >= 7 * 86_400_000,
      accountAgeDays: profile?.ownerCreatedAt
        ? Math.floor((nowMs - profile.ownerCreatedAt.getTime()) / 86_400_000)
        : 0,
      verifiedCustomers30d: stats.verifiedCustomers,
      verifiedDomains30d: stats.verifiedDomains,
      bounceRate: stats.outbound > 0 ? stats.failed / stats.outbound : 0,
    };
    if (this.reputationCache.size > 5_000) this.reputationCache.clear();
    this.reputationCache.set(workspaceId, { value, expires: nowMs + 10 * 60_000 });
    return value;
  }

  /**
   * A queued reply whose ticket is in the trash: marked failed with DELIVERY_HELD_TICKET_DELETED
   * instead of being dropped silently, so it is visible, retryable, and queued again on restore.
   * False when the message is not such a reply.
   */
  async holdDeliveryOfDeletedTicket(workspaceId: WorkspaceId, messageId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(messageId)) return false;
    const repo = this.repo(workspaceId);
    const m = await repo.findMessageById(this.parseId(messageId));
    if (m?.direction !== 'out' || m.delivery?.status !== 'queued') return false;
    if (!(await repo.findTrashedTicket(m.ticketId))) return false;
    await this.recordDelivery(workspaceId, messageId, {
      status: 'failed',
      attempts: m.delivery.attempts,
      error: DELIVERY_HELD_TICKET_DELETED,
    });
    return true;
  }

  /** Records a delivery attempt's outcome and emits `message.updated`. */
  async recordDelivery(
    workspaceId: WorkspaceId,
    messageId: string,
    outcome: { status: 'sent' | 'queued' | 'failed'; attempts: number; error?: string },
  ): Promise<void> {
    await this.tx(async (tx) => {
      const repo = this.repo(workspaceId);
      const m = await repo.findMessageById(this.parseId(messageId), tx.session);
      if (!m?.delivery) return;
      if (m.delivery.status === 'sent') return; // never downgrade a delivered message
      const now = this.now();
      const updated = await repo.updateMessage(
        m._id,
        {
          $set: {
            'delivery.status': outcome.status,
            'delivery.attempts': outcome.attempts,
            'delivery.lastError': outcome.error ?? null,
            ...(outcome.status === 'sent' ? { 'delivery.sentAt': now } : {}),
          },
        },
        tx.session,
      );
      if (!updated?.delivery) return;
      tx.emit(
        'message.updated',
        {
          ticketId: String(m.ticketId),
          messageId,
          delivery: toMessage(updated).delivery ?? {
            status: outcome.status,
            attempts: outcome.attempts,
            lastError: null,
            sentAt: null,
          },
        },
        SYSTEM_ACTOR,
      );
      if (outcome.status === 'failed') {
        this.audit(tx, workspaceId, SYSTEM, 'ticket.delivery_failed', String(m.ticketId), {
          messageId,
          error: outcome.error ?? null,
        });
      }
    });
  }

  // ---------------------------------------------------------------- inbound mail

  /** Webhook replay protection (Mailgun tokens). */
  rememberWebhookToken(
    workspaceId: WorkspaceId,
    provider: string,
    token: string,
  ): Promise<boolean> {
    return this.repo(workspaceId).rememberWebhookToken(provider, token, this.now());
  }

  /** Stores an idempotency receipt for mail that is deliberately not turned into a ticket. */
  async recordIgnored(
    workspaceId: WorkspaceId,
    email: InboundEmail,
    reason: string,
  ): Promise<'ignored' | 'duplicate'> {
    const inserted = await this.repo(workspaceId).insertReceipt({
      provider: email.provider,
      providerMessageId: email.messageId,
      outcome: 'ignored',
      reason,
      senderDomain: domainOf(email.from?.address),
      ticketId: null,
      receivedAt: this.now(),
    });
    return inserted ? 'ignored' : 'duplicate';
  }

  /** Checks the flood caps; returns the cap that is exhausted, if any. */
  private async floodCap(
    repo: TicketsRepository,
    email: InboundEmail,
    customerId: string | null,
    senderVerified: boolean,
  ): Promise<InboundOutcome['cap'] | null> {
    const l = { ...DEFAULT_INBOUND_LIMITS, ...this.deps.inboundLimits };
    const now = this.now().getTime();
    const hourAgo = new Date(now - 3_600_000);
    if (customerId) {
      // Loop protection per customer. A verified sender's window counts only verified mail, so
      // spoofed mail in a customer's name cannot use up the real customer's window (RM1).
      const since = new Date(now - l.senderWindowMs);
      const recent = await repo.countRecentInbound(customerId, since, senderVerified);
      if (recent >= l.perSenderWindow) return 'sender';
      // Authenticated mail from a known customer is exempt from the domain and workspace caps
      // (re-review RM1): a flood cannot lock genuine customers out.
      if (senderVerified) return null;
    }
    const domain = domainOf(email.from?.address);
    if (
      domain &&
      !senderVerified &&
      (await repo.countReceiptsSince(hourAgo, domain)) >= l.perDomainHour
    ) {
      return 'domain';
    }
    if ((await repo.countReceiptsSince(hourAgo)) >= l.perWorkspaceHour) return 'workspace_hour';
    if ((await repo.countReceiptsSince(new Date(now - 86_400_000))) >= l.perWorkspaceDay) {
      return 'workspace_day';
    }
    return null;
  }

  /**
   * Finds the conversation an inbound mail belongs to: its In-Reply-To/References against the
   * stored Message-IDs, then the reply token, then (for a known sender) the ids their earlier
   * authenticated mail quoted within QUOTED_ID_LOOKBACK_MS. The last step covers a transport that
   * replaces the Message-ID we mint (the Gmail API, ADR-0020): the customer's client then quotes
   * an id we never stored, which becomes known once one of their replies has reached the ticket.
   */
  private async threadTarget(
    repo: TicketsRepository,
    email: InboundEmail,
    replyTokenValue: string | null,
    customerId: string | null,
  ): Promise<TicketDoc | null> {
    const ids = [...new Set([...email.references, ...(email.inReplyTo ? [email.inReplyTo] : [])])];
    let ticket: TicketDoc | null = null;
    const hit = await repo.findByEmailIds(ids);
    if (hit) ticket = await repo.findTicket(hit.ticketId);
    if (!ticket && replyTokenValue) ticket = await repo.findTicketByReplyToken(replyTokenValue);
    if (!ticket && customerId) {
      const since = new Date(this.now().getTime() - QUOTED_ID_LOOKBACK_MS);
      ticket = await repo.findTicketQuotedBy(customerId, ids, since);
    }
    // Follow merges (bounded) so replies to a merged duplicate land on the surviving ticket.
    for (let hops = 0; ticket?.mergedIntoId && hops < 5; hops++) {
      ticket = await repo.findTicket(ticket.mergedIntoId);
    }
    return ticket;
  }

  /**
   * Persists an inbound mail (receipt, customer, message, ticket create/reopen, events, SLA jobs)
   * in one transaction. Idempotent on Message-ID: a second delivery returns `duplicate` and
   * changes nothing. Must run in the channel's tenant scope.
   */
  async ingestInbound(
    workspaceId: WorkspaceId,
    channelId: string,
    email: InboundEmail,
    replyTokenValue: string | null,
    senderVerified = false,
    /** Admin release from the quarantine (RM1): the caps were already applied once. */
    opts: { release?: boolean } = {},
  ): Promise<InboundOutcome> {
    const repo = this.repo(workspaceId);
    if (opts.release) await repo.dropThrottledReceipt(email.messageId);
    if (await repo.receiptExists(email.messageId)) return { status: 'duplicate' };
    const from = email.from;
    if (!from) return { status: await this.recordIgnored(workspaceId, email, 'no_sender') };
    const known = await repo.findCustomerByEmail(from.address);
    const exempt = senderVerified && known !== null;
    const cap = opts.release
      ? null
      : await this.floodCap(repo, email, known ? String(known._id) : null, senderVerified);
    if (cap) {
      const inserted = await repo.insertReceipt({
        provider: email.provider,
        providerMessageId: email.messageId,
        outcome: 'throttled',
        reason: cap,
        senderDomain: domainOf(from.address),
        senderVerified,
        exempt,
        ticketId: null,
        receivedAt: this.now(),
      });
      return inserted ? { status: 'throttled', cap } : { status: 'duplicate' };
    }
    const target = await this.threadTarget(
      repo,
      email,
      replyTokenValue,
      known ? String(known._id) : null,
    );
    // A mail continues a conversation only when its sender is that conversation's customer AND
    // passed authentication; otherwise (spoofed From, a CC'd third party, a leaked Message-ID or
    // reply token) it opens a new ticket flagged unverified (review M1).
    const sameCustomer = target?.customer.email === from.address;
    const reply =
      target && target.status !== 'closed' && sameCustomer && senderVerified ? target : null;
    const unverifiedSender = !senderVerified;
    const targets = reply
      ? reply.status === 'resolved'
        ? await this.targets(workspaceId, reply.priority)
        : null
      : await this.targets(workspaceId, 'normal');
    // Ids first: small allowlisted files are written before the transaction (ADR-0022) and carry
    // the message and ticket they belong to. Refused files stay metadata with a note; the mail
    // itself is never refused for its attachments.
    const messageId = new mongoose.Types.ObjectId();
    const ticketId = reply?._id ?? new mongoose.Types.ObjectId();
    let files = await this.storeAttachments(workspaceId, ticketId, messageId, email.attachments);

    const write = () =>
      this.tx(async (tx) => {
        const r = this.repo(workspaceId);
        const now = this.now();
        // Only authenticated mail marks the customer as having written in: a spoofed From must
        // not unlock the solicited reply allowance (re-review RH1).
        const customer = await r.upsertCustomer(from.address, from.name, now, !reply, tx.session, {
          inbound: senderVerified,
        });
        const receipt = await r.insertReceipt(
          {
            provider: email.provider,
            providerMessageId: email.messageId,
            outcome: 'ticket',
            reason: opts.release ? 'released' : null,
            senderDomain: domainOf(from.address),
            senderVerified,
            exempt: exempt || opts.release === true,
            ticketId,
            receivedAt: now,
          },
          tx.session,
        );
        if (!receipt) throw new DuplicateInbound();
        const message = await r.insertMessage(
          {
            _id: messageId,
            ticketId,
            direction: 'in',
            authorType: 'customer',
            authorId: String(customer._id),
            text: email.text,
            htmlSanitized: email.html,
            email: {
              messageId: email.messageId,
              inReplyTo: email.inReplyTo,
              references: email.references,
              from: from.address,
              to: email.to.map((a) => a.address),
              cc: email.cc.map((a) => a.address),
              subject: email.subject,
              senderVerified,
            },
            attachments: files.attachments,
            attachmentsOmitted: email.attachmentsOmitted,
            delivery: null,
            createdAt: now,
          },
          tx.session,
        );
        let ticket: TicketDoc;
        let created = false;
        if (reply) {
          const fresh = await r.findTicket(reply._id, tx.session);
          if (!fresh) throw notFound();
          const next: TicketStatus = 'open';
          const patch = statusPatch(fresh, next, now);
          const sla = patch.reopened ? reopenSla(fresh.sla, targets, now) : fresh.sla;
          const state = {
            sla,
            status: next,
            firstResponseAt: fresh.firstResponseAt,
            createdAt: fresh.createdAt,
          };
          const updated = await r.updateTicket(
            fresh._id,
            {
              $set: { ...patch.set, sla, ...slaSummary(state), lastMessageAt: now, updatedAt: now },
              $inc: { 'counts.inbound': 1 },
            },
            tx.session,
          );
          if (!updated) throw notFound();
          ticket = updated;
          if (patch.reopened) this.enqueueAll(tx, slaJobs(workspaceId, String(ticket._id), state));
          const changes = ['lastMessageAt', ...(fresh.status !== next ? ['status'] : [])];
          tx.emit(
            'message.created',
            { ticketId: String(ticket._id), message: toMessageSummary(message) },
            SYSTEM_ACTOR,
          );
          tx.emit('ticket.updated', { ticket: toTicket(ticket), changes }, SYSTEM_ACTOR);
        } else {
          const sla = initialSla(targets, now);
          const state = { sla, status: 'open' as const, firstResponseAt: null, createdAt: now };
          ticket = await r.insertTicket(
            {
              _id: ticketId,
              number: await r.nextTicketNumber(tx.session),
              subject: email.subject,
              status: 'open',
              priority: 'normal',
              category: null,
              sentiment: null,
              aiStatus: null,
              channel: 'email',
              channelId,
              customer: { id: customer._id, email: customer.email, name: customer.name },
              assigneeId: null,
              tags: [],
              sla,
              ...slaSummary(state),
              firstResponseAt: null,
              resolvedAt: null,
              closedAt: null,
              lastMessageAt: now,
              counts: { inbound: 1, outbound: 0, notes: 0 },
              mergedIntoId: null,
              replyToken: replyToken(),
              unverifiedSender,
              // Referenced an existing conversation but was not threaded onto it (RL2).
              possibleDuplicateOfId: target?._id ?? null,
              createdAt: now,
              updatedAt: now,
            },
            tx.session,
          );
          created = true;
          const dto = toTicket(ticket);
          tx.emit('ticket.created', { ticket: dto }, SYSTEM_ACTOR);
          tx.emit(
            'message.created',
            { ticketId: dto.id, message: toMessageSummary(message) },
            SYSTEM_ACTOR,
          );
          this.enqueueAll(tx, slaJobs(workspaceId, dto.id, state));
          this.audit(tx, workspaceId, SYSTEM, 'ticket.created', dto.id, {
            number: ticket.number,
            source: 'email',
            provider: email.provider,
            channelId,
          });
        }
        this.deps.onCustomerMessage?.(tx, {
          workspaceId,
          ticketId: String(ticket._id),
          messageId: String(messageId),
          created,
        });
        return { status: 'accepted' as const, ticketId: String(ticket._id), created };
      });
    try {
      try {
        return await write();
      } catch (err) {
        // The files took bytes the message itself needed (review M3): the mail is kept, its files
        // become metadata noted `quota_exceeded`, and the write is tried once more.
        if (!isQuotaError(err) || files.written.length === 0) throw err;
        await this.deps.attachments?.discard(workspaceId, files.written);
        files = {
          attachments: files.attachments.map((a) =>
            a.fileId ? { ...a, fileId: null, note: 'quota_exceeded' as const } : a,
          ),
          written: [],
        };
        return await write();
      }
    } catch (err) {
      await this.discardUnlessCommitted(workspaceId, messageId, files.written);
      if (err instanceof DuplicateInbound) return { status: 'duplicate' };
      if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000) {
        // The Message-ID is already stored (our own outbound mail came back, or a racing delivery).
        return { status: 'duplicate' };
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- widget conversations (Phase 7)

  /** The widget's view of its ticket; null when it does not exist or is not a widget ticket. */
  async widgetConversation(
    workspaceId: WorkspaceId,
    ticketId: string,
  ): Promise<WidgetConversationState | null> {
    const t = await this.repo(workspaceId).findTicket(this.parseId(ticketId));
    if (t?.channel !== 'widget') return null;
    return widgetState(t);
  }

  /**
   * Public messages of a widget conversation (customer messages and replies, never internal
   * notes), oldest first: the newest `limit`, or those after `afterId`.
   */
  async widgetThread(
    workspaceId: WorkspaceId,
    ticketId: string,
    opts: { afterId?: string; limit: number },
  ): Promise<WidgetThreadMessage[]> {
    const repo = this.repo(workspaceId);
    const rows = await repo.listPublicMessages(this.parseId(ticketId), {
      ...(opts.afterId ? { afterId: this.parseId(opts.afterId) } : {}),
      limit: opts.limit,
    });
    const ticket = rows.some((m) => m.mergedFromTicketId)
      ? await repo.findTicket(this.parseId(ticketId))
      : null;
    const foreign = ticket ? await this.foreignOrigins(repo, ticket, rows) : new Set<string>();
    return rows.map((m) =>
      toWidgetThreadMessage(
        m,
        m.mergedFromTicketId ? foreign.has(String(m.mergedFromTicketId)) || !ticket : false,
      ),
    );
  }

  /**
   * Origins of merged-in messages that belong to another customer than `ticket` (or no longer
   * exist): their files are listed to the widget visitor as metadata only and never served, so a
   * merge cannot hand one customer's files to another (ADR-0023).
   */
  private async foreignOrigins(
    repo: TicketsRepository,
    ticket: TicketDoc,
    messages: readonly Pick<MessageDoc, 'mergedFromTicketId'>[],
  ): Promise<Set<string>> {
    const ids = [
      ...new Set(
        messages.flatMap((m) => (m.mergedFromTicketId ? [String(m.mergedFromTicketId)] : [])),
      ),
    ];
    if (ids.length === 0) return new Set();
    const origins = await repo.findTickets(ids.map((id) => this.parseId(id)));
    const own = new Set(
      origins
        .filter((o) => String(o.customer.id) === String(ticket.customer.id))
        .map((o) => String(o._id)),
    );
    return new Set(ids.filter((id) => !own.has(id)));
  }

  /**
   * A visitor's message. Without `ticketId` it opens the conversation: a ticket on the widget
   * channel with the visitor as customer (a verified email, or a synthetic `.invalid` address
   * for anonymous visitors, so no mail can ever be sent to it). With `ticketId` it continues the
   * conversation and reopens a resolved one; a closed or merged conversation is refused.
   *
   * AI-first chat (ADR-0019, `ai`): an `answer` conversation starts with the AI assistant, no
   * SLA and no triage, and enqueues the answer job and its watchdog; `handover` hands over in
   * the same transaction. Once a person has the conversation it stays with people (sticky).
   */
  async widgetCustomerMessage(
    workspaceId: WorkspaceId,
    input: {
      ticketId: string | null;
      /** Pre-assigned id for a new conversation (the widget claims it on the visitor first). */
      newTicketId?: string;
      customer: { email: string; name: string | null };
      text: string;
      visitorId: string;
      /**
       * AI triage for this message (Phase 7 review H1): `now` (verified visitor, first message,
       * inside the widget's AI slice), `defer` (anonymous: when a member opens the ticket) or
       * `none` (later messages; a conversation is triaged once).
       */
      triage: 'now' | 'defer' | 'none';
      /** Files the visitor attached (strict: a refused file refuses the message, ADR-0022). */
      files?: readonly OfferedFile[];
      ai?: WidgetAiMode;
      /** Pre-assigned message id, so the caller can tell whether a failed write committed. */
      messageId?: string;
    },
  ): Promise<{
    conversation: WidgetConversationState;
    message: WidgetThreadMessage;
    /** The AI mode actually applied (the requested one, or none when the AI no longer held it). */
    aiApplied: WidgetAiMode['mode'];
  }> {
    const ws = workspaceId;
    const existing = input.ticketId
      ? await this.repo(ws).findTicket(this.parseId(input.ticketId))
      : null;
    if (input.ticketId && existing?.channel !== 'widget') throw notFound();
    if (existing && (existing.mergedIntoId || existing.status === 'closed')) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'CONVERSATION_CLOSED',
        'This conversation is closed; start a new one',
      );
    }
    const requested = input.ai ?? { mode: 'none' as const };
    const priority = existing?.priority ?? 'normal';
    const targets =
      !existing || existing.status === 'resolved' || requested.mode === 'handover'
        ? await this.targets(ws, priority)
        : null;
    // The AI assistant never reads files (ADR-0022): the widget hands a chat the AI holds over
    // before a file lands in it. An answer requested with a file is a stale decision.
    if (input.files?.length && requested.mode === 'answer') {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'AI_CHAT_STATE',
        'The conversation changed; send the message again',
      );
    }
    const messageId = input.messageId
      ? this.parseId(input.messageId)
      : new mongoose.Types.ObjectId();
    const ticketId =
      existing?._id ??
      (input.newTicketId ? this.parseId(input.newTicketId) : new mongoose.Types.ObjectId());
    const files = input.files?.length
      ? await this.widgetAttachments(ws, ticketId, messageId, input.files)
      : { attachments: [], written: [] };
    try {
      return await this.widgetMessageTx(ws, input, existing, targets, {
        messageId,
        ticketId,
        attachments: files.attachments,
      });
    } catch (err) {
      await this.discardUnlessCommitted(ws, messageId, files.written);
      throw err;
    }
  }

  /**
   * Discards the files written for a message whose write failed, unless the message did commit:
   * a commit that reports an unknown result after succeeding (UnknownTransactionCommitResult)
   * must not leave a stored message pointing at deleted files (review L4). When the check itself
   * fails the files are kept; the daily orphan sweep removes them if nothing refers to them.
   */
  private async discardUnlessCommitted(
    ws: WorkspaceId,
    messageId: mongoose.Types.ObjectId,
    written: StoredBatch['written'],
  ): Promise<void> {
    if (written.length === 0 || !this.deps.attachments) return;
    const committed = await this.repo(ws)
      .findMessageById(messageId)
      .then((m) => m !== null)
      .catch(() => true);
    if (committed) {
      this.deps.logger.warn(
        { workspaceId: ws, messageId: String(messageId) },
        'message write reported a failure but the message exists: its files are kept',
      );
      return;
    }
    await this.deps.attachments.discard(ws, written);
  }

  /**
   * Whether a message was stored: true, false, or null when the check itself failed. Callers
   * whose write reported a failure use it before giving anything back (review L4): a commit can
   * succeed and still report UnknownTransactionCommitResult.
   */
  async messageCommitted(workspaceId: WorkspaceId, messageId: string): Promise<boolean | null> {
    if (!mongoose.isValidObjectId(messageId)) return false;
    return this.repo(workspaceId)
      .findMessageById(new mongoose.Types.ObjectId(messageId))
      .then((m) => m !== null)
      .catch(() => null);
  }

  /** Strict store of a visitor's files; refused when content storage is off. */
  private async widgetAttachments(
    ws: WorkspaceId,
    ticketId: mongoose.Types.ObjectId,
    messageId: mongoose.Types.ObjectId,
    files: readonly OfferedFile[],
  ): Promise<StoredBatch> {
    if (!this.deps.attachments) {
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'ATTACHMENTS_DISABLED',
        'Attachments are not available here',
      );
    }
    return this.deps.attachments.storeAll(ws, ticketId, messageId, files, 'strict');
  }

  private widgetMessageTx(
    ws: WorkspaceId,
    input: Parameters<TicketsService['widgetCustomerMessage']>[1],
    existing: TicketDoc | null,
    targets: SlaTargets | null,
    ids: {
      messageId: mongoose.Types.ObjectId;
      ticketId: mongoose.Types.ObjectId;
      attachments: StoredBatch['attachments'];
    },
  ): Promise<{
    conversation: WidgetConversationState;
    message: WidgetThreadMessage;
    aiApplied: WidgetAiMode['mode'];
  }> {
    const { messageId, ticketId } = ids;
    const requested = input.ai ?? { mode: 'none' as const };
    return this.tx(async (tx) => {
      const r = this.repo(ws);
      const now = this.now();
      const customer = await r.upsertCustomer(
        input.customer.email,
        input.customer.name,
        now,
        !existing,
        tx.session,
      );
      const message = await r.insertMessage(
        {
          _id: messageId,
          ticketId,
          direction: 'in',
          authorType: 'customer',
          authorId: String(customer._id),
          text: input.text,
          htmlSanitized: null,
          email: null,
          attachments: ids.attachments,
          attachmentsOmitted: 0,
          delivery: null,
          createdAt: now,
        },
        tx.session,
      );
      let ticket: TicketDoc;
      let ai: WidgetAiMode = requested;
      if (existing) {
        const fresh = this.requireOpenForChange(await r.findTicket(existing._id, tx.session));
        if (fresh.status === 'closed') {
          throw AppError.withReason(
            409,
            'CONFLICT',
            'CONVERSATION_CLOSED',
            'This conversation is closed; start a new one',
          );
        }
        const aiState = fresh.aiChat?.state ?? null;
        const aiOpen = aiState === 'ai_active' || aiState === 'ai_resolved';
        // Sticky handover and classic chats: the AI never (re)starts on them. A conversation the
        // AI still holds always leaves it explicitly (answer or handover), never silently.
        if (!aiOpen) ai = { mode: 'none' };
        else if (ai.mode === 'none') {
          // The widget decides the AI mode for chats the AI holds (answer or handover, with the
          // tenant's handover copy). Getting none here means it decided on a stale view: refuse,
          // and the visitor's retry is decided again.
          throw AppError.withReason(
            409,
            'CONFLICT',
            'AI_CHAT_STATE',
            'The conversation changed; send the message again',
          );
        }
        const patch = statusPatch(fresh, 'open', now);
        const changes = ['lastMessageAt', ...(fresh.status !== 'open' ? ['status'] : [])];
        if (aiOpen) {
          // Still the AI's: no SLA runs (a handover below starts it). A visitor reopening an
          // AI resolution reverses it (reported as a reopen).
          const reopenedAi = aiState === 'ai_resolved';
          const set: Record<string, unknown> = {
            ...patch.set,
            lastMessageAt: now,
            updatedAt: now,
            'aiChat.lastInboundId': messageId,
          };
          if (reopenedAi) {
            set['aiChat.state'] = 'ai_active';
            set['aiChat.resolution'] = null;
            set['aiChat.lastReopenedAt'] = now;
            set['tags'] = fresh.tags.filter((tag) => tag !== AI_RESOLVED_TAG);
            changes.push('aiChat', 'tags');
          }
          const updated = await r.updateTicketIf(
            fresh._id,
            { 'aiChat.state': op({ $in: AI_OPEN_STATES }) },
            {
              $set: set,
              $inc: { 'counts.inbound': 1, ...(reopenedAi ? { 'aiChat.reopenCount': 1 } : {}) },
            },
            tx.session,
          );
          if (!updated) throw new TransactionConflictError(new Error('AI chat state changed'));
          ticket = updated;
        } else {
          const sla = patch.reopened ? reopenSla(fresh.sla, targets, now) : fresh.sla;
          const state = {
            sla,
            status: 'open' as const,
            firstResponseAt: fresh.firstResponseAt,
            createdAt: fresh.createdAt,
            slaStartedAt: fresh.slaStartedAt,
          };
          const updated = await r.updateTicket(
            fresh._id,
            {
              $set: { ...patch.set, sla, ...slaSummary(state), lastMessageAt: now, updatedAt: now },
              $inc: { 'counts.inbound': 1 },
            },
            tx.session,
          );
          if (!updated) throw notFound();
          ticket = updated;
          if (patch.reopened) this.enqueueAll(tx, slaJobs(ws, String(ticket._id), state));
        }
        tx.emit(
          'message.created',
          { ticketId: String(ticket._id), message: toMessageSummary(message) },
          SYSTEM_ACTOR,
        );
        tx.emit('ticket.updated', { ticket: toTicket(ticket), changes }, SYSTEM_ACTOR);
      } else {
        const aiFirst = ai.mode !== 'none';
        // AI-first chats have no SLA until a handover starts the clock (slaStartedAt).
        const sla = aiFirst ? initialSla(null, now) : initialSla(targets, now);
        const state = {
          sla,
          status: 'open' as const,
          firstResponseAt: null,
          createdAt: now,
          ...(aiFirst ? { slaStartedAt: null } : {}),
        };
        // A conversation opened with a file and no caption is named after the file.
        const lead = input.text.split('\n', 1)[0]?.trim() ?? '';
        const firstLine = lead.length > 0 ? lead : (ids.attachments[0]?.name.trim() ?? '');
        ticket = await r.insertTicket(
          {
            _id: ticketId,
            number: await r.nextTicketNumber(tx.session),
            subject: (firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine) || 'Chat',
            status: 'open',
            priority: 'normal',
            category: null,
            sentiment: null,
            aiStatus: null,
            channel: 'widget',
            channelId: null,
            customer: { id: customer._id, email: customer.email, name: customer.name },
            assigneeId: null,
            tags: [],
            sla,
            ...slaSummary(state),
            firstResponseAt: null,
            resolvedAt: null,
            closedAt: null,
            lastMessageAt: now,
            counts: { inbound: 1, outbound: 0, notes: 0, ai: 0 },
            mergedIntoId: null,
            replyToken: replyToken(),
            unverifiedSender: false,
            triageDeferred: !aiFirst && input.triage === 'defer',
            ...(aiFirst
              ? {
                  slaStartedAt: null,
                  aiChat: {
                    state: 'ai_active' as const,
                    turns: 0,
                    startedAt: now,
                    lastTurnAt: null,
                    lastInboundId: messageId,
                    lastAnswerId: null,
                    handover: null,
                    summary: null,
                    resolution: null,
                    reopenCount: 0,
                    lastReopenedAt: null,
                    followUpEmail: null,
                    followUpEmailChanges: 0,
                    visitorVerified: ai.mode !== 'none' && ai.visitorVerified,
                  },
                }
              : {}),
            createdAt: now,
            updatedAt: now,
          },
          tx.session,
        );
        const dto = toTicket(ticket);
        tx.emit('ticket.created', { ticket: dto }, SYSTEM_ACTOR);
        tx.emit(
          'message.created',
          { ticketId: dto.id, message: toMessageSummary(message) },
          SYSTEM_ACTOR,
        );
        if (!aiFirst) this.enqueueAll(tx, slaJobs(ws, dto.id, state));
        this.audit(tx, ws, WIDGET_VISITOR, 'ticket.created', dto.id, {
          number: ticket.number,
          source: 'widget',
          visitorId: input.visitorId,
          ...(aiFirst ? { aiFirst: true } : {}),
        });
      }
      let aiApplied: WidgetAiMode['mode'] = 'none';
      if (ai.mode === 'answer') {
        aiApplied = 'answer';
        this.deps.onAiChatMessage?.(tx, {
          workspaceId: ws,
          ticketId: String(ticket._id),
          messageId: String(messageId),
          at: now,
        });
      } else if (ai.mode === 'handover') {
        const handed = await this.applyHandover(tx, ws, ticket, ai.handover, targets, now);
        if (handed) {
          ticket = handed;
          aiApplied = 'handover';
        }
      } else if (input.triage === 'now') {
        this.deps.onCustomerMessage?.(tx, {
          workspaceId: ws,
          ticketId: String(ticket._id),
          messageId: String(messageId),
          created: !existing,
          source: 'widget',
        });
      }
      return {
        conversation: widgetState(ticket),
        message: toWidgetThreadMessage(message),
        aiApplied,
      };
    });
  }

  /** First-response target (minutes) for a priority, or null without an SLA policy. */
  async firstResponseTargetMins(
    workspaceId: WorkspaceId,
    priority: TicketPriority,
  ): Promise<number | null> {
    return (await this.targets(workspaceId, priority))?.firstResponseMins ?? null;
  }

  /** The current assistant name, or null when it cannot be read (the line is still written). */
  private async currentAssistantName(ws: string): Promise<string | null> {
    try {
      return (await this.deps.aiAssistantName?.(ws))?.slice(0, 40) ?? null;
    } catch (err) {
      this.deps.logger.warn({ err }, 'AI assistant name unavailable');
      return null;
    }
  }

  /** Inserts a fixed system line (ADR-0019): out, authorType `system`, no author, delivered. */
  private async insertSystemLine(
    tx: OutboxTx,
    ws: string,
    ticketId: mongoose.Types.ObjectId,
    kind: Exclude<AiChatMessageKind, 'answer'>,
    text: string,
    now: Date,
    assistantName?: string,
  ): Promise<MessageDoc> {
    const name = assistantName ?? (await this.currentAssistantName(ws));
    const line = await this.repo(ws).insertMessage(
      {
        ticketId,
        direction: 'out',
        authorType: 'system',
        authorId: null,
        text,
        htmlSanitized: null,
        email: null,
        attachments: [],
        attachmentsOmitted: 0,
        delivery: { status: 'sent', attempts: 0, lastError: null, sentAt: now },
        ai: { turnId: null, kind, citations: [], assistantName: name },
        createdAt: now,
      },
      tx.session,
    );
    tx.emit(
      'message.created',
      { ticketId: String(ticketId), message: toMessageSummary(line) },
      SYSTEM_ACTOR,
    );
    return line;
  }

  /**
   * Hands an AI-first chat to the team inside `tx` (ADR-0019): state `handed_over` (sticky), the
   * SLA clock starts now, the `ai-handover` tag, the visitor's system line, triage (verified now,
   * anonymous when a member opens it), `ticket.updated` + `ai.chat.handover` and an audit entry.
   * Returns null when the AI no longer holds the conversation (idempotent).
   */
  private async applyHandover(
    tx: OutboxTx,
    ws: WorkspaceId,
    t: TicketDoc,
    h: AiHandoverInput,
    targets: SlaTargets | null,
    now: Date,
    actor?: Actor,
  ): Promise<TicketDoc | null> {
    const r = this.repo(ws);
    if (!t.aiChat || !AI_OPEN_STATES.includes(t.aiChat.state)) return null;
    const status = t.status === 'resolved' ? ('open' as const) : t.status;
    const patch = statusPatch(t, status, now);
    const sla = initialSla(targets, now);
    const state = {
      sla,
      status,
      firstResponseAt: t.firstResponseAt,
      createdAt: t.createdAt,
      slaStartedAt: now,
    };
    const tags = handoverTags(t.tags);
    const updated = await r.updateTicketIf(
      t._id,
      { 'aiChat.state': op({ $in: AI_OPEN_STATES }) },
      {
        $set: {
          ...patch.set,
          sla,
          ...slaSummary(state),
          slaStartedAt: now,
          tags,
          triageDeferred: h.triage === 'defer',
          'aiChat.state': 'handed_over',
          'aiChat.handover': {
            reason: h.reason,
            at: now,
            gate: h.gate,
            matched: h.matched ? h.matched.slice(0, 60) : null,
          },
          'aiChat.resolution': null,
          ...(h.summary ? { 'aiChat.summary': h.summary } : {}),
          updatedAt: now,
        },
      },
      tx.session,
    );
    if (!updated) return null;
    const id = String(updated._id);
    await this.insertSystemLine(
      tx,
      ws,
      updated._id,
      h.reason === 'agent_takeover' ? 'takeover' : 'handover',
      h.text,
      now,
    );
    this.enqueueAll(tx, slaJobs(ws, id, state));
    if (h.triage === 'now') {
      const latest = await r.latestCustomerMessage(updated._id, tx.session);
      if (latest) {
        this.deps.onCustomerMessage?.(tx, {
          workspaceId: ws,
          ticketId: id,
          messageId: String(latest._id),
          created: false,
          source: 'widget',
        });
      }
    }
    const who = actor ?? (h.by === 'visitor' ? WIDGET_VISITOR : SYSTEM);
    const changes = ['aiChat', 'sla', 'tags', ...(t.status !== status ? ['status'] : [])];
    tx.emit('ticket.updated', { ticket: toTicket(updated), changes }, who.sse);
    tx.emit(
      'ai.chat.handover',
      { ticketId: id, number: updated.number, reason: h.reason, at: now.toISOString() },
      who.sse,
    );
    this.audit(
      tx,
      ws,
      who,
      h.reason === 'agent_takeover' ? 'ticket.ai_takeover' : 'ticket.ai_handover',
      id,
      { reason: h.reason, gate: h.gate, previousState: t.aiChat.state },
    );
    return updated;
  }

  /**
   * Hands an AI-first chat to the team (job, watchdog, visitor request or feedback). Returns
   * whether this call handed it over; false when it was no longer the AI's (idempotent).
   * `expectInboundId`: only while that visitor message is still the latest (job decisions).
   */
  async widgetHandover(
    workspaceId: WorkspaceId,
    ticketId: string,
    h: AiHandoverInput & { expectInboundId?: string; onlyActive?: boolean; unanswered?: boolean },
  ): Promise<{ handedOver: boolean; conversation: WidgetConversationState | null }> {
    const ws = workspaceId;
    const id = this.parseId(ticketId);
    const pre = await this.repo(ws).findTicket(id);
    if (pre?.channel !== 'widget') return { handedOver: false, conversation: null };
    const targets = await this.targets(ws, pre.priority);
    return this.tx(async (tx) => {
      const t = await this.repo(ws).findTicket(id, tx.session);
      if (!t || t.mergedIntoId || t.status === 'closed') {
        return { handedOver: false, conversation: t ? widgetState(t) : null };
      }
      const allowed = h.onlyActive ? ['ai_active'] : AI_OPEN_STATES;
      // `unanswered` (watchdog, sweep): an answer to that message already went out (the answer
      // is stored before its turn record), so there is nothing to rescue (re-review L-2).
      const stale =
        h.expectInboundId !== undefined &&
        (String(t.aiChat?.lastInboundId ?? '') !== h.expectInboundId ||
          (h.unanswered === true &&
            String(t.aiChat?.answeredInboundId ?? '') === h.expectInboundId));
      if (!t.aiChat || !allowed.includes(t.aiChat.state) || stale) {
        return { handedOver: false, conversation: widgetState(t) };
      }
      const updated = await this.applyHandover(tx, ws, t, h, targets, this.now());
      return { handedOver: updated !== null, conversation: widgetState(updated ?? t) };
    });
  }

  /**
   * Stores the AI assistant's answer to `sourceMessageId` (ADR-0019), only while the AI still
   * holds the conversation AND that visitor message is still the latest one (a conditional
   * write: a newer visitor message, a handover or an agent takeover all win). The AI disclosure
   * line goes above the first answer. AI answers never set `firstResponseAt`, never count as
   * outbound and never make the conversation "answered".
   */
  async widgetAiAnswer(
    workspaceId: WorkspaceId,
    input: {
      ticketId: string;
      sourceMessageId: string;
      turnId: string;
      text: string;
      citations: { documentId: string; docVersion: number; title: string; anchor: string | null }[];
      intro: string;
      /** The name used in the intro line (stored on the intro and the answer). */
      assistantName?: string;
      summary: TicketAiChatDoc['summary'];
      audit: Record<string, unknown>;
    },
  ): Promise<{ status: 'sent'; messageId: string } | { status: 'superseded' }> {
    const ws = workspaceId;
    const id = this.parseId(input.ticketId);
    return this.tx(async (tx) => {
      const r = this.repo(ws);
      const now = this.now();
      const t = await r.findTicket(id, tx.session);
      if (
        t?.aiChat?.state !== 'ai_active' ||
        t.mergedIntoId ||
        t.status === 'closed' ||
        String(t.aiChat.lastInboundId ?? '') !== input.sourceMessageId
      ) {
        return { status: 'superseded' as const };
      }
      // The disclosure line goes first, once per conversation (ids order lines of one instant).
      if (t.aiChat.turns === 0 && t.aiChat.reopenCount === 0) {
        await this.insertSystemLine(tx, ws, t._id, 'intro', input.intro, now, input.assistantName);
      }
      const answerId = new mongoose.Types.ObjectId();
      const updated = await r.updateTicketIf(
        t._id,
        {
          'aiChat.state': 'ai_active',
          'aiChat.lastInboundId': this.parseId(input.sourceMessageId),
        },
        {
          $set: {
            lastMessageAt: now,
            updatedAt: now,
            'aiChat.lastTurnAt': now,
            'aiChat.lastAnswerId': answerId,
            'aiChat.answeredInboundId': this.parseId(input.sourceMessageId),
            ...(input.summary ? { 'aiChat.summary': input.summary } : {}),
          },
          $inc: { 'aiChat.turns': 1, 'counts.ai': 1 },
        },
        tx.session,
      );
      if (!updated) throw new TransactionConflictError(new Error('AI chat state changed'));
      const answer = await r.insertMessage(
        {
          _id: answerId,
          ticketId: t._id,
          direction: 'out',
          authorType: 'ai',
          authorId: null,
          text: input.text,
          htmlSanitized: null,
          email: null,
          attachments: [],
          attachmentsOmitted: 0,
          delivery: { status: 'sent', attempts: 0, lastError: null, sentAt: now },
          ai: {
            turnId: this.parseId(input.turnId),
            kind: 'answer',
            citations: input.citations.slice(0, 3),
            assistantName: input.assistantName?.slice(0, 40) ?? null,
          },
          createdAt: now,
        },
        tx.session,
      );
      tx.emit(
        'message.created',
        { ticketId: input.ticketId, message: toMessageSummary(answer) },
        SYSTEM_ACTOR,
      );
      tx.emit(
        'ticket.updated',
        { ticket: toTicket(updated), changes: ['aiChat', 'lastMessageAt'] },
        SYSTEM_ACTOR,
      );
      this.deps.onAiAnswer?.(tx, {
        workspaceId: ws,
        ticketId: input.ticketId,
        answerMessageId: String(answerId),
        at: now,
      });
      this.audit(tx, ws, SYSTEM, 'ticket.ai_replied', input.ticketId, {
        turnId: input.turnId,
        messageId: String(answerId),
        ...input.audit,
      });
      return { status: 'sent' as const, messageId: String(answerId) };
    });
  }

  /**
   * Resolves an AI-first chat as resolved by AI (ADR-0019): `visitor_confirmed` (the visitor
   * pressed "Yes" on the latest answer) or `assumed_idle` (no reply, feedback or handover since
   * that answer). Only while the AI holds it and `answerMessageId` is still its latest answer
   * with no newer visitor message. Returns whether it changed anything.
   */
  async widgetAiResolve(
    workspaceId: WorkspaceId,
    ticketId: string,
    input: { answerMessageId: string; by: AiResolvedBy; text: string | null },
  ): Promise<{ resolved: boolean; conversation: WidgetConversationState | null }> {
    const ws = workspaceId;
    const id = this.parseId(ticketId);
    return this.tx(async (tx) => {
      const r = this.repo(ws);
      const now = this.now();
      const t = await r.findTicket(id, tx.session);
      if (!t?.aiChat || t.mergedIntoId) {
        return { resolved: false, conversation: t ? widgetState(t) : null };
      }
      const c = t.aiChat;
      const answer = this.parseId(input.answerMessageId);
      if (c.state !== 'ai_active' || String(c.lastAnswerId ?? '') !== input.answerMessageId) {
        return { resolved: false, conversation: widgetState(t) };
      }
      // A visitor message after the answer means the conversation moved on.
      const latestIn = c.lastInboundId
        ? await r.findMessageById(c.lastInboundId, tx.session)
        : null;
      const answerDoc = await r.findMessage(t._id, answer, tx.session);
      if (!answerDoc || (latestIn && latestIn.createdAt > answerDoc.createdAt)) {
        return { resolved: false, conversation: widgetState(t) };
      }
      const patch = statusPatch(t, 'resolved', now);
      const tags = t.tags.includes(AI_RESOLVED_TAG)
        ? t.tags
        : t.tags.length < 20
          ? [...t.tags, AI_RESOLVED_TAG]
          : t.tags;
      const state = {
        sla: t.sla,
        status: 'resolved' as const,
        firstResponseAt: t.firstResponseAt,
        createdAt: t.createdAt,
        slaStartedAt: t.slaStartedAt,
      };
      const updated = await r.updateTicketIf(
        t._id,
        { 'aiChat.state': 'ai_active', 'aiChat.lastAnswerId': answer },
        {
          $set: {
            ...patch.set,
            ...slaSummary(state),
            tags,
            'aiChat.state': 'ai_resolved',
            'aiChat.resolution': { by: input.by, at: now },
            updatedAt: now,
          },
        },
        tx.session,
      );
      if (!updated) return { resolved: false, conversation: widgetState(t) };
      if (input.text) await this.insertSystemLine(tx, ws, t._id, 'resolved', input.text, now);
      const actor = input.by === 'visitor_confirmed' ? WIDGET_VISITOR : SYSTEM;
      tx.emit(
        'ticket.updated',
        { ticket: toTicket(updated), changes: ['status', 'aiChat', 'tags'] },
        actor.sse,
      );
      this.audit(tx, ws, actor, 'ticket.ai_resolved', ticketId, {
        by: input.by,
        answerMessageId: input.answerMessageId,
      });
      return { resolved: true, conversation: widgetState(updated) };
    });
  }

  /**
   * Stores the (unverified) follow-up email an anonymous visitor left after an AI handover. At
   * most `maxChanges` changes per conversation; nothing is ever mailed to it automatically.
   */
  async widgetFollowUpEmail(
    workspaceId: WorkspaceId,
    ticketId: string,
    email: string,
    maxChanges: number,
  ): Promise<WidgetConversationState | 'not_allowed' | 'limit'> {
    const ws = workspaceId;
    const id = this.parseId(ticketId);
    return this.tx(async (tx) => {
      const r = this.repo(ws);
      const t = await r.findTicket(id, tx.session);
      if (
        t?.aiChat?.state !== 'handed_over' ||
        t.aiChat.visitorVerified ||
        t.mergedIntoId ||
        t.status === 'closed'
      ) {
        return 'not_allowed' as const;
      }
      if (t.aiChat.followUpEmail === email) return widgetState(t);
      if (t.aiChat.followUpEmailChanges >= maxChanges) return 'limit' as const;
      const now = this.now();
      const updated = await r.updateTicketIf(
        t._id,
        {
          'aiChat.state': 'handed_over',
          'aiChat.followUpEmailChanges': op({ $lt: maxChanges }),
        },
        {
          $set: { 'aiChat.followUpEmail': email, updatedAt: now },
          $inc: { 'aiChat.followUpEmailChanges': 1 },
        },
        tx.session,
      );
      if (!updated) return 'limit' as const;
      tx.emit('ticket.updated', { ticket: toTicket(updated), changes: ['aiChat'] }, SYSTEM_ACTOR);
      this.audit(tx, ws, WIDGET_VISITOR, 'ticket.follow_up_email_saved', ticketId, {
        changes: updated.aiChat?.followUpEmailChanges ?? 0,
      });
      return widgetState(updated);
    });
  }

  /** Raw AI chat state of a ticket for the AI module (summary card, job context). */
  async aiChatState(
    workspaceId: WorkspaceId,
    ticketId: string,
  ): Promise<{ ticket: TicketDoc; aiChat: TicketAiChatDoc } | null> {
    const t = await this.repo(workspaceId).findTicket(this.parseId(ticketId));
    return t?.aiChat ? { ticket: t, aiChat: t.aiChat } : null;
  }

  /**
   * Ticket trash (T4): a chat the AI is still answering (`ai_active`) is taken over when it is
   * deleted, like a merge, so the AI stops and a restore brings back a chat people handle; the
   * restore applies the same step as a safety net. AI-resolved, handed-over and closed chats are
   * left exactly as they are (a restore brings them back unchanged). `tickets` are read before
   * the transaction (SLA targets are read here, out of it); the returned step runs inside it on
   * the live ticket and returns the tickets it took over, by id.
   */
  async aiTakeoverStep(
    workspaceId: WorkspaceId,
    tickets: readonly TicketDoc[],
  ): Promise<(tx: OutboxTx, actor: Actor) => Promise<Map<string, TicketDoc>>> {
    const ws = workspaceId;
    const answering = (t: TicketDoc | null): t is TicketDoc =>
      t?.aiChat?.state === 'ai_active' && t.status !== 'closed' && !t.mergedIntoId;
    const held = tickets.filter((t) => answering(t));
    const targets = new Map<TicketPriority, SlaTargets | null>();
    for (const p of new Set(held.map((t) => t.priority))) targets.set(p, await this.targets(ws, p));
    return async (tx, actor) => {
      const out = new Map<string, TicketDoc>();
      const now = this.now();
      for (const pre of held) {
        const t = await this.repo(ws).findTicket(pre._id, tx.session);
        if (!answering(t)) continue;
        // Targets of the priority the ticket has now (read up front; rarely changed meanwhile).
        const sla = targets.has(t.priority)
          ? (targets.get(t.priority) ?? null)
          : await this.targets(ws, t.priority);
        const updated = await this.applyHandover(tx, ws, t, takeoverInput(), sla, now, actor);
        if (updated) out.set(String(updated._id), updated);
      }
      return out;
    };
  }

  /**
   * A member takes an AI-first chat from the AI assistant (ADR-0019): sticky handover with
   * reason `agent_takeover`, SLA from now, the visitor sees that a teammate joined.
   */
  async takeOverAiChat(ctx: TenantContext, ticketId: string): Promise<Ticket> {
    const ws = ctx.workspaceId;
    const id = this.parseId(ticketId);
    const pre = this.requireOpenForChange(await this.repo(ws).findTicket(id));
    if (!aiHeld(pre)) throw aiChatNotActive();
    const targets = await this.targets(ws, pre.priority);
    return this.tx(async (tx) => {
      const t = this.requireOpenForChange(await this.repo(ws).findTicket(id, tx.session));
      if (!aiHeld(t)) throw aiChatNotActive();
      const updated = await this.applyHandover(
        tx,
        ws,
        t,
        takeoverInput(),
        targets,
        this.now(),
        actorFromContext(ctx),
      );
      if (!updated) throw aiChatNotActive();
      return toTicket(updated);
    });
  }

  /**
   * Ephemeral "is typing" signal on a widget conversation (Phase 7). Goes through the outbox so
   * every instance's streams see it; callers throttle it. Returns false for other tickets.
   */
  async widgetTyping(
    workspaceId: WorkspaceId,
    ticketId: string,
    author: 'visitor' | 'agent' | 'ai',
    userId: string | null,
  ): Promise<boolean> {
    if (!/^[a-f0-9]{24}$/.test(ticketId)) return false;
    const t = await this.repo(workspaceId).findTicket(this.parseId(ticketId));
    if (t?.channel !== 'widget' || t.mergedIntoId) return false;
    await this.tx((tx) => {
      tx.emit(
        'conversation.typing',
        { ticketId, author, userId },
        userId ? { type: 'user', id: userId } : SYSTEM_ACTOR,
      );
      return Promise.resolve();
    });
    return true;
  }
}
