import {
  aiHandoverReasonSchema,
  hasPermission,
  NOTIFICATION_CAP_PER_USER,
  NOTIFICATION_LIMITS,
  notificationTypeSchema,
  objectIdSchema,
  slaKindSchema,
  type MarkNotificationReadResponse,
  type MarkNotificationsReadResponse,
  type Notification,
  type NotificationListQuery,
  type NotificationListResponse,
  type NotificationReadEvent,
  type Role,
  type SseActor,
  type SseEventData,
} from '@resolve/shared';
import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import * as z from 'zod';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { PermanentJobError, type JobQueue, type JobSpec } from '../../infra/jobs/queue.js';
import { notificationModel, type NotificationDoc } from '../../infra/mongo/models/notifications.js';
import { ticketingModels, type TicketDoc } from '../../infra/mongo/models/ticketing.js';
import { runOutboxTransaction, type EventDoc } from '../../infra/mongo/outbox.js';
import { op } from '../../infra/mongo/trusted.js';
import type { TenantContext } from '../context.js';
import {
  RECIPIENTS_PER_EVENT,
  type StoredNotificationCreated,
  type StoredNotificationRead,
} from '../realtime/recipient-events.js';
import { SYSTEM_ACTOR } from '../realtime/publisher.js';

/*
 * Notification feed (ADR-0024). Committed ticket events become `notifications.fanout` jobs in the
 * same outbox transaction (a pure hook, so nothing runs on the request path); the job reads the
 * ticket and the members, writes one notification per recipient and emits them live in one
 * transaction, then trims each recipient's feed to the cap.
 */

export const NOTIFICATION_FANOUT_JOB = 'notifications.fanout';
/** Upper bound of recipients per event (members beyond it are not notified, and it is logged). */
export const MAX_RECIPIENTS = 500;
/** Label of anonymous widget visitors (their typed name is unverified and never shown here). */
export const WEBSITE_VISITOR = 'Website visitor';

const fanoutPayloadSchema = z.object({
  kind: notificationTypeSchema,
  ticketId: objectIdSchema,
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  actorType: z.enum(['user', 'api_key', 'system']),
  actorId: z.string().nullable(),
  preview: z.string().max(400).nullable(),
  slaKind: slaKindSchema.nullable(),
  handoverReason: aiHandoverReasonSchema.nullable(),
  assigneeId: z.string().nullable(),
});
export type FanoutPayload = z.infer<typeof fanoutPayloadSchema>;

/** A member as the fan-out sees it (from MySQL, the source of truth for membership). */
export interface Recipient {
  userId: string;
  role: Role;
  displayName: string;
}

export interface NotificationsServiceDeps {
  connection: Connection;
  queue: JobQueue;
  clock: Clock;
  logger: Logger;
  /** Live members of a workspace with their roles (tenant scope). */
  members: (workspaceId: string) => Promise<Recipient[]>;
}

/** Collapses whitespace and cuts to `max` characters (with an ellipsis when cut). */
export function clip(text: string, max: number): string {
  // Control and bidi-override characters never reach a label (they could reorder the line).
  const flat = text
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
    .replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Who a customer is, for a notification title. Anonymous widget visitors are "Website visitor"
 * (their typed name is unverified); mail from a sender that failed authentication shows the
 * address, never its display name, so a spoofed name cannot pose as someone else.
 */
export function customerLabel(t: Pick<TicketDoc, 'customer' | 'unverifiedSender'>): string {
  const email = t.customer.email;
  if (email.toLowerCase().endsWith('@widget.invalid')) return WEBSITE_VISITOR;
  const name = t.unverifiedSender ? '' : (t.customer.name?.trim() ?? '');
  return clip(name || email, NOTIFICATION_LIMITS.actorLabel);
}

/**
 * Who hears about an event: members who can read tickets; for a new ticket or an AI handover all
 * of them; for a customer reply or an SLA breach the assignee, or everyone while unassigned; for
 * an assignment the new assignee. Never the member who caused it.
 */
export function selectRecipients(
  p: Pick<FanoutPayload, 'kind' | 'actorType' | 'actorId' | 'assigneeId'>,
  ticketAssigneeId: string | null,
  members: readonly Recipient[],
): Recipient[] {
  const readers = members.filter((m) => hasPermission(m.role, 'tickets.read'));
  const find = (id: string | null) => (id ? readers.find((m) => m.userId === id) : undefined);
  let out: Recipient[];
  switch (p.kind) {
    case 'ticket_created':
    case 'ai_handover':
      out = readers;
      break;
    case 'customer_reply':
    case 'sla_breached': {
      const assignee = find(ticketAssigneeId);
      out = assignee ? [assignee] : readers;
      break;
    }
    case 'ticket_assigned': {
      const assignee = find(p.assigneeId);
      out = assignee ? [assignee] : [];
      break;
    }
  }
  return p.actorType === 'user' ? out.filter((r) => r.userId !== p.actorId) : out;
}

const AI_HELD = new Set(['ai_active', 'ai_resolved']);

interface TicketEventData {
  ticket?: { id?: string; assigneeId?: string | null; aiChat?: { state?: string } | null };
  changes?: string[];
}
interface MessageEventData {
  ticketId?: string;
  message?: { direction?: string; authorType?: string; preview?: string };
}

export class NotificationsService {
  private readonly log: Logger;

  constructor(private readonly deps: NotificationsServiceDeps) {
    this.log = deps.logger.child({ component: 'notifications' });
  }

  private model() {
    return notificationModel(this.deps.connection);
  }

  // ---------------------------------------------------------------- outbox hook (pure)

  /**
   * Jobs for the events of one committed transaction: a new ticket (not while the AI assistant
   * holds a widget chat), a customer reply (not the first message of a new ticket), an AI
   * handover to people, an assignment, an SLA breach. One keyed job per source event.
   */
  static jobsFor(workspaceId: string, events: readonly EventDoc[]): JobSpec[] {
    const created = new Set<string>();
    const firstPreview = new Map<string, string>();
    for (const e of events) {
      if (e.type === 'ticket.created') {
        const id = (e.data as TicketEventData).ticket?.id;
        if (id) created.add(id);
      } else if (e.type === 'message.created') {
        const d = e.data as MessageEventData;
        if (d.ticketId && d.message?.direction === 'in' && !firstPreview.has(d.ticketId)) {
          firstPreview.set(d.ticketId, d.message.preview ?? '');
        }
      }
    }
    const jobs: JobSpec[] = [];
    const push = (e: EventDoc, p: Omit<FanoutPayload, 'seq' | 'at' | 'actorType' | 'actorId'>) => {
      const payload: FanoutPayload = {
        ...p,
        seq: e.seq,
        at: new Date(e.createdAt).toISOString(),
        actorType: e.actor.type,
        actorId: e.actor.id,
      };
      jobs.push({
        type: NOTIFICATION_FANOUT_JOB,
        workspaceId,
        payload,
        priorityClass: 'interactive',
        maxAttempts: 5,
        idempotencyKey: `ntf:${workspaceId}:${String(e.seq)}`,
      });
    };
    const none = { preview: null, slaKind: null, handoverReason: null, assigneeId: null };
    for (const e of events) {
      switch (e.type) {
        case 'ticket.created': {
          const t = (e.data as TicketEventData).ticket;
          if (!t?.id || t.aiChat?.state === 'ai_active') break;
          push(e, {
            ...none,
            kind: 'ticket_created',
            ticketId: t.id,
            preview: firstPreview.get(t.id) ?? null,
          });
          break;
        }
        case 'message.created': {
          const d = e.data as MessageEventData;
          if (!d.ticketId || created.has(d.ticketId)) break;
          if (d.message?.direction !== 'in' || d.message.authorType !== 'customer') break;
          push(e, {
            ...none,
            kind: 'customer_reply',
            ticketId: d.ticketId,
            preview: d.message.preview ?? null,
          });
          break;
        }
        case 'ai.chat.handover': {
          const d = e.data as SseEventData<'ai.chat.handover'>;
          if (d.reason === 'agent_takeover') break;
          push(e, { ...none, kind: 'ai_handover', ticketId: d.ticketId, handoverReason: d.reason });
          break;
        }
        case 'ticket.updated': {
          const d = e.data as TicketEventData;
          const assignee = d.ticket?.assigneeId;
          if (!d.ticket?.id || !assignee || !d.changes?.includes('assigneeId')) break;
          // Taking a ticket yourself is not news to you.
          if (e.actor.type === 'user' && e.actor.id === assignee) break;
          push(e, {
            ...none,
            kind: 'ticket_assigned',
            ticketId: d.ticket.id,
            assigneeId: assignee,
          });
          break;
        }
        case 'sla.breached': {
          const d = e.data as SseEventData<'sla.breached'>;
          push(e, { ...none, kind: 'sla_breached', ticketId: d.ticketId, slaKind: d.kind });
          break;
        }
        default:
          break;
      }
    }
    return jobs;
  }

  // ---------------------------------------------------------------- fan-out job

  /**
   * `notifications.fanout` (tenant scope of the job). Idempotent: a re-run skips recipients that
   * already have the notification (unique `sourceKey`), so a lost lease never notifies twice.
   */
  async fanout(workspaceId: string, raw: Record<string, unknown>): Promise<number> {
    const parsed = fanoutPayloadSchema.safeParse(raw);
    if (!parsed.success) throw new PermanentJobError('invalid notifications.fanout payload');
    const p = parsed.data;
    const ticket = await ticketingModels(this.deps.connection)
      .tickets.findOne({
        workspaceId,
        _id: op({ $eq: new mongoose.Types.ObjectId(p.ticketId) }),
        deletedAt: null,
      })
      .lean<TicketDoc>()
      .exec();
    // Deleted, purged or merged away meanwhile: nothing to tell anyone.
    if (!ticket || ticket.mergedIntoId) return 0;
    const aiState = ticket.aiChat?.state ?? null;
    if (p.kind === 'ticket_created' && aiState === 'ai_active') return 0;
    if (p.kind === 'customer_reply' && aiState && AI_HELD.has(aiState)) return 0;
    if (p.kind === 'ticket_assigned' && ticket.assigneeId !== p.assigneeId) return 0;

    const members = await this.deps.members(workspaceId);
    const byId = new Map(members.map((m) => [m.userId, m]));
    let recipients = selectRecipients(p, ticket.assigneeId, members);
    if (recipients.length > MAX_RECIPIENTS) {
      this.log.warn(
        { workspaceId, members: recipients.length, max: MAX_RECIPIENTS },
        'notification recipients capped',
      );
      recipients = recipients.slice(0, MAX_RECIPIENTS);
    }
    if (recipients.length === 0) return 0;

    const actorLabel =
      p.kind === 'ticket_assigned'
        ? this.memberActorLabel(p, byId)
        : clip(customerLabel(ticket), NOTIFICATION_LIMITS.actorLabel);
    const common: Omit<Notification, 'id' | 'readAt'> = {
      type: p.kind,
      ticketId: p.ticketId,
      ticketNumber: ticket.number,
      subject: clip(ticket.subject, NOTIFICATION_LIMITS.subject),
      snippet:
        p.kind === 'ticket_created' || p.kind === 'customer_reply'
          ? clip(p.preview ?? '', NOTIFICATION_LIMITS.snippet)
          : '',
      actorLabel,
      slaKind: p.kind === 'sla_breached' ? p.slaKind : null,
      handoverReason: p.kind === 'ai_handover' ? p.handoverReason : null,
      createdAt: p.at,
    };
    const sourceKey = `seq:${String(p.seq)}`;
    const created = await runOutboxTransaction(
      this.deps.connection,
      this.deps.queue,
      async (tx) => {
        const existing = await this.model()
          .find({
            workspaceId,
            userId: op({ $in: recipients.map((r) => r.userId) }),
            sourceKey,
          })
          .select({ userId: 1 })
          .session(tx.session)
          .lean<Pick<NotificationDoc, 'userId'>[]>()
          .exec();
        const done = new Set(existing.map((d) => d.userId));
        const docs = recipients
          .filter((r) => !done.has(r.userId))
          .map((r) => ({
            _id: new mongoose.Types.ObjectId(),
            workspaceId,
            userId: r.userId,
            type: common.type,
            ticketId: new mongoose.Types.ObjectId(p.ticketId),
            ticketNumber: common.ticketNumber,
            subject: common.subject,
            snippet: common.snippet,
            actorLabel: common.actorLabel,
            slaKind: common.slaKind,
            handoverReason: common.handoverReason,
            sourceKey,
            createdAt: new Date(p.at),
            readAt: null,
          }));
        if (docs.length === 0) return [];
        await this.model().insertMany(docs, { session: tx.session });
        for (let i = 0; i < docs.length; i += RECIPIENTS_PER_EVENT) {
          const data: StoredNotificationCreated = {
            ticketId: p.ticketId,
            notification: common,
            recipients: docs
              .slice(i, i + RECIPIENTS_PER_EVENT)
              .map((d) => ({ userId: d.userId, id: String(d._id) })),
          };
          tx.emit('notification.created', data, SYSTEM_ACTOR);
        }
        return docs.map((d) => d.userId);
      },
      { now: () => this.deps.clock.now() },
    );
    await this.trim(workspaceId, created.result);
    return created.result.length;
  }

  private memberActorLabel(p: FanoutPayload, byId: Map<string, Recipient>): string {
    if (p.actorType === 'api_key') return 'An integration';
    if (p.actorType === 'system' || !p.actorId) return 'Resolve';
    const name = byId.get(p.actorId)?.displayName.trim() ?? '';
    return clip(name === '' ? 'A teammate' : name, NOTIFICATION_LIMITS.actorLabel);
  }

  /** Keeps each member's newest NOTIFICATION_CAP_PER_USER notifications in this workspace. */
  async trim(workspaceId: string, userIds: readonly string[]): Promise<number> {
    if (userIds.length === 0) return 0;
    const over = await this.model()
      .aggregate<{ _id: string }>([
        { $match: { workspaceId, userId: op({ $in: [...userIds] }) } },
        { $group: { _id: '$userId', n: { $sum: 1 } } },
        { $match: { n: op({ $gt: NOTIFICATION_CAP_PER_USER }) } },
      ])
      .exec();
    let removed = 0;
    for (const { _id: userId } of over) {
      const [boundary] = await this.model()
        .find({ workspaceId, userId })
        .sort({ _id: -1 })
        .skip(NOTIFICATION_CAP_PER_USER - 1)
        .limit(1)
        .select({ _id: 1 })
        .lean<Pick<NotificationDoc, '_id'>[]>()
        .exec();
      if (!boundary) continue;
      const r = await this.model()
        .deleteMany({ workspaceId, userId, _id: op({ $lt: boundary._id }) })
        .exec();
      removed += r.deletedCount;
    }
    return removed;
  }

  // ---------------------------------------------------------------- member routes

  private requireMember(ctx: TenantContext): string {
    if (ctx.principal.kind !== 'user' || !ctx.role) {
      throw AppError.forbidden('Notifications belong to signed-in members');
    }
    return ctx.principal.userId;
  }

  private unread(workspaceId: string, userId: string): Promise<number> {
    return this.model().countDocuments({ workspaceId, userId, readAt: null }).exec();
  }

  async list(ctx: TenantContext, q: NotificationListQuery): Promise<NotificationListResponse> {
    const userId = this.requireMember(ctx);
    const ws = ctx.workspaceId;
    const docs = await this.model()
      .find({
        workspaceId: ws,
        userId,
        ...(q.before ? { _id: op({ $lt: new mongoose.Types.ObjectId(q.before) }) } : {}),
      })
      .sort({ _id: -1 })
      .limit(q.limit + 1)
      .lean<NotificationDoc[]>()
      .exec();
    const page = docs.slice(0, q.limit);
    const last = page.at(-1);
    return {
      notifications: page.map(toNotification),
      unreadCount: await this.unread(ws, userId),
      nextBefore: docs.length > q.limit && last ? String(last._id) : null,
    };
  }

  async markRead(ctx: TenantContext, id: string): Promise<MarkNotificationReadResponse> {
    const userId = this.requireMember(ctx);
    const ws = ctx.workspaceId;
    const oid = new mongoose.Types.ObjectId(id);
    const { result } = await runOutboxTransaction(
      this.deps.connection,
      this.deps.queue,
      async (tx) => {
        const own = { workspaceId: ws, userId, _id: op({ $eq: oid }) };
        const doc = await this.model()
          .findOneAndUpdate(
            { ...own, readAt: null },
            { $set: { readAt: this.deps.clock.now() } },
            { new: true, session: tx.session },
          )
          .lean<NotificationDoc>()
          .exec();
        const unreadCount = await this.model()
          .countDocuments({ workspaceId: ws, userId, readAt: null })
          .session(tx.session)
          .exec();
        if (doc) {
          this.emitRead(tx, ctx, { scope: 'one', id, ticketId: String(doc.ticketId), unreadCount });
          return { notification: toNotification(doc), unreadCount };
        }
        // Already read, or not this member's: another member's id is a plain 404.
        const read = await this.model()
          .findOne(own)
          .session(tx.session)
          .lean<NotificationDoc>()
          .exec();
        if (!read) throw AppError.notFound('Notification not found');
        return { notification: toNotification(read), unreadCount };
      },
      { now: () => this.deps.clock.now() },
    );
    return result;
  }

  markAllRead(ctx: TenantContext): Promise<MarkNotificationsReadResponse> {
    return this.markMany(ctx, null);
  }

  markTicketRead(ctx: TenantContext, ticketId: string): Promise<MarkNotificationsReadResponse> {
    return this.markMany(ctx, ticketId);
  }

  private async markMany(
    ctx: TenantContext,
    ticketId: string | null,
  ): Promise<MarkNotificationsReadResponse> {
    const userId = this.requireMember(ctx);
    const ws = ctx.workspaceId;
    const ticketFilter = ticketId
      ? { ticketId: op({ $eq: new mongoose.Types.ObjectId(ticketId) }) }
      : {};
    // Nothing unread: answer without a write (opening a ticket calls this every time).
    const pending = await this.model()
      .countDocuments({ workspaceId: ws, userId, readAt: null, ...ticketFilter })
      .exec();
    if (pending === 0) return { updated: 0, unreadCount: await this.unread(ws, userId) };
    const { result } = await runOutboxTransaction(
      this.deps.connection,
      this.deps.queue,
      async (tx) => {
        const r = await this.model()
          .updateMany(
            { workspaceId: ws, userId, readAt: null, ...ticketFilter },
            { $set: { readAt: this.deps.clock.now() } },
            { session: tx.session },
          )
          .exec();
        const unreadCount = await this.model()
          .countDocuments({ workspaceId: ws, userId, readAt: null })
          .session(tx.session)
          .exec();
        if (r.modifiedCount > 0) {
          this.emitRead(tx, ctx, {
            scope: ticketId ? 'ticket' : 'all',
            id: null,
            ticketId,
            unreadCount,
          });
        }
        return { updated: r.modifiedCount, unreadCount };
      },
      { now: () => this.deps.clock.now() },
    );
    return result;
  }

  private emitRead(
    tx: { emit: (type: 'notification.read', data: unknown, actor: SseActor) => void },
    ctx: TenantContext,
    change: NotificationReadEvent,
  ): void {
    const userId = this.requireMember(ctx);
    const data: StoredNotificationRead = { ...change, userId };
    tx.emit('notification.read', data, { type: 'user', id: userId });
  }

  // ---------------------------------------------------------------- erasure

  /** A member left or was removed: their feed in that workspace goes (tenant scope). */
  async forgetMember(workspaceId: string, userId: string): Promise<number> {
    const r = await this.model().deleteMany({ workspaceId, userId }).exec();
    return r.deletedCount;
  }
}

export function toNotification(d: NotificationDoc): Notification {
  return {
    id: String(d._id),
    type: d.type,
    ticketId: String(d.ticketId),
    ticketNumber: d.ticketNumber,
    subject: d.subject,
    snippet: d.snippet,
    actorLabel: d.actorLabel,
    slaKind: d.slaKind,
    handoverReason: d.handoverReason,
    createdAt: d.createdAt.toISOString(),
    readAt: d.readAt ? d.readAt.toISOString() : null,
  };
}
