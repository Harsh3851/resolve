import { randomBytes } from 'node:crypto';
import {
  hasPermission,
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
import type { MessageDoc, TicketDoc } from '../../infra/mongo/models/ticketing.js';
import type { StoredFile } from '../../infra/storage/attachment-store.js';
import {
  runOutboxTransaction,
  TransactionConflictError,
  type OutboxTx,
} from '../../infra/mongo/outbox.js';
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
import { toMessage, toMessageSummary, toTicket } from './mapping.js';
import {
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
}

/** A public message of a widget conversation (internal notes never appear). */
export interface WidgetThreadMessage {
  id: string;
  direction: 'in' | 'out';
  text: string;
  /** Names and sizes of the files on the message (the widget shows them; content stays private). */
  attachments: { name: string; size: number }[];
  createdAt: Date;
}

function toWidgetThreadMessage(m: MessageDoc): WidgetThreadMessage {
  return {
    id: String(m._id),
    direction: m.direction === 'out' ? 'out' : 'in',
    text: m.text,
    attachments: m.attachments.map((a) => ({ name: a.name, size: a.size })),
    createdAt: m.createdAt,
  };
}

class DuplicateInbound extends Error {}

const replyToken = () => randomBytes(12).toString('hex');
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
    const [byStatus, mine, unassigned] = await Promise.all([
      repo.countByStatus(),
      userId ? repo.countTickets({ status: active, assigneeId: userId }) : Promise.resolve(0),
      repo.countTickets({ status: active, assigneeId: null }),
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

    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const t = this.requireOpenForChange(await repo.findTicket(id, tx.session));
      const now = this.now();
      const changes: string[] = [];
      const set: Partial<TicketDoc> = {};
      const subject =
        input.subject === undefined ? undefined : maskPaymentCards(input.subject).text;
      if (subject !== undefined && subject !== t.subject) {
        set.subject = subject;
        changes.push('subject');
      }
      if (input.category !== undefined && input.category !== t.category) {
        set.category = input.category;
        changes.push('category');
      }
      if (input.tags !== undefined && JSON.stringify(input.tags) !== JSON.stringify(t.tags)) {
        set.tags = input.tags;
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
          { sla, status, firstResponseAt: t.firstResponseAt, createdAt: t.createdAt },
          targets ?? null,
        );
        changes.push('priority');
      }
      if (changes.length === 0) return toTicket(t);
      const state = { sla, status, firstResponseAt: t.firstResponseAt, createdAt: t.createdAt };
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
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const t = this.requireOpenForChange(await repo.findTicket(id, tx.session));
      if (t.assigneeId === assigneeId) return toTicket(t);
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
      pre.status === 'resolved' || pre.status === 'closed'
        ? await this.targets(ws, pre.priority)
        : null;
    const fromAddress = addressOf(this.deps.mailFrom);
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const t = this.requireOpenForChange(await repo.findTicket(id, tx.session));
      const now = this.now();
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
    return this.tx(async (tx) => {
      const repo = this.repo(ws);
      const t = this.requireOpenForChange(await repo.findTicket(target, tx.session));
      if (t.status === 'closed') {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'MERGE_NOT_ALLOWED',
          'Reopen the ticket before merging into it',
        );
      }
      const sources = await repo.findTickets(sourceIds, tx.session);
      if (sources.length !== sourceIds.length) throw notFound();
      if (sources.some((s) => s.mergedIntoId)) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'MERGE_NOT_ALLOWED',
          'A ticket was already merged',
        );
      }
      const now = this.now();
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
    if (action.type === 'status') {
      for (const p of ['low', 'normal', 'high', 'urgent'] as const) {
        reopenTargets.set(p, await this.targets(ws, p));
      }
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
        const t = found.get(id);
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
        let update: UpdateQuery<TicketDoc> | null = null;
        let changes: string[] = [];
        let state = {
          sla: t.sla,
          status: t.status,
          firstResponseAt: t.firstResponseAt,
          createdAt: t.createdAt,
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
            const tags = [...new Set([...t.tags, ...action.tags])].slice(0, 20);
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
          results.push({ id, outcome: 'unchanged', ticket: toTicket(t) });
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

  /** Finds the conversation an inbound mail belongs to (headers first, then the reply token). */
  private async threadTarget(
    repo: TicketsRepository,
    email: InboundEmail,
    replyTokenValue: string | null,
  ): Promise<TicketDoc | null> {
    const ids = [...email.references, ...(email.inReplyTo ? [email.inReplyTo] : [])];
    let ticket: TicketDoc | null = null;
    const hit = await repo.findByEmailIds([...new Set(ids)]);
    if (hit) ticket = await repo.findTicket(hit.ticketId);
    if (!ticket && replyTokenValue) ticket = await repo.findTicketByReplyToken(replyTokenValue);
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
    const target = await this.threadTarget(repo, email, replyTokenValue);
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
      await this.deps.attachments?.discard(workspaceId, files.written);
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
    return {
      id: String(t._id),
      status: t.status,
      createdAt: t.createdAt,
      merged: t.mergedIntoId !== null,
      answered: t.counts.outbound > 0,
    };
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
    return rows.map(toWidgetThreadMessage);
  }

  /**
   * A visitor's message. Without `ticketId` it opens the conversation: a ticket on the widget
   * channel with the visitor as customer (a verified email, or a synthetic `.invalid` address
   * for anonymous visitors, so no mail can ever be sent to it). With `ticketId` it continues the
   * conversation and reopens a resolved one; a closed or merged conversation is refused.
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
    },
  ): Promise<{ conversation: WidgetConversationState; message: WidgetThreadMessage }> {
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
    const targets = existing
      ? existing.status === 'resolved'
        ? await this.targets(ws, existing.priority)
        : null
      : await this.targets(ws, 'normal');
    const messageId = new mongoose.Types.ObjectId();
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
      await this.deps.attachments?.discard(ws, files.written);
      throw err;
    }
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
  ): Promise<{ conversation: WidgetConversationState; message: WidgetThreadMessage }> {
    const { messageId, ticketId } = ids;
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
        const patch = statusPatch(fresh, 'open', now);
        const sla = patch.reopened ? reopenSla(fresh.sla, targets, now) : fresh.sla;
        const state = {
          sla,
          status: 'open' as const,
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
        if (patch.reopened) this.enqueueAll(tx, slaJobs(ws, String(ticket._id), state));
        tx.emit(
          'message.created',
          { ticketId: String(ticket._id), message: toMessageSummary(message) },
          SYSTEM_ACTOR,
        );
        tx.emit(
          'ticket.updated',
          {
            ticket: toTicket(ticket),
            changes: ['lastMessageAt', ...(fresh.status !== 'open' ? ['status'] : [])],
          },
          SYSTEM_ACTOR,
        );
      } else {
        const sla = initialSla(targets, now);
        const state = { sla, status: 'open' as const, firstResponseAt: null, createdAt: now };
        const firstLine = input.text.split('\n', 1)[0]?.trim() ?? '';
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
            counts: { inbound: 1, outbound: 0, notes: 0 },
            mergedIntoId: null,
            replyToken: replyToken(),
            unverifiedSender: false,
            triageDeferred: input.triage === 'defer',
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
        this.enqueueAll(tx, slaJobs(ws, dto.id, state));
        this.audit(tx, ws, WIDGET_VISITOR, 'ticket.created', dto.id, {
          number: ticket.number,
          source: 'widget',
          visitorId: input.visitorId,
        });
      }
      if (input.triage === 'now') {
        this.deps.onCustomerMessage?.(tx, {
          workspaceId: ws,
          ticketId: String(ticket._id),
          messageId: String(messageId),
          created: !existing,
          source: 'widget',
        });
      }
      return {
        conversation: {
          id: String(ticket._id),
          status: ticket.status,
          createdAt: ticket.createdAt,
          merged: false,
          answered: ticket.counts.outbound > 0,
        },
        message: toWidgetThreadMessage(message),
      };
    });
  }

  /**
   * Ephemeral "is typing" signal on a widget conversation (Phase 7). Goes through the outbox so
   * every instance's streams see it; callers throttle it. Returns false for other tickets.
   */
  async widgetTyping(
    workspaceId: WorkspaceId,
    ticketId: string,
    author: 'visitor' | 'agent',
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
