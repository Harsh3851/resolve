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
  type SseEventData,
} from '@resolve/shared';
import mongoose, { type ClientSession, type Connection } from 'mongoose';
import type { Logger } from 'pino';
import * as z from 'zod';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { PermanentJobError, type JobQueue, type JobSpec } from '../../infra/jobs/queue.js';
import { notificationModel, type NotificationDoc } from '../../infra/mongo/models/notifications.js';
import { ticketingModels, type TicketDoc } from '../../infra/mongo/models/ticketing.js';
import { runOutboxTransaction, type EventDoc } from '../../infra/mongo/outbox.js';
import type { SystemEvent } from '../../infra/mongo/system-events.js';
import { op } from '../../infra/mongo/trusted.js';
import type { TenantContext } from '../context.js';
import {
  RECIPIENTS_PER_EVENT,
  type StoredNotificationCreated,
} from '../realtime/recipient-events.js';
import { SYSTEM_ACTOR } from '../realtime/publisher.js';

/*
 * Notification feed (ADR-0024). Committed ticket events become `notifications.fanout` jobs in the
 * same outbox transaction (a pure hook, so nothing runs on the request path). The job runs in the
 * queue's own `notify` lane, so fan-outs never wait behind bulk work nor delay a reply's mail. It
 * reads the ticket and the members, then writes one notification per recipient and emits them
 * live in one transaction (re-reading the ticket inside it), re-checks the ticket and the
 * membership after the commit (a purge or removal that raced it wins), and trims feeds that grew
 * past the cap plus a margin. Read receipts never touch the workspace event log: they go to the
 * member's own open streams through the system event bus.
 */

export const NOTIFICATION_FANOUT_JOB = 'notifications.fanout';
/**
 * Upper bound of recipients per event. Beyond it the rule is explicit (`capRecipients`): the
 * ticket's assignee, then owners, admins, agents and viewers, each in join order; it is logged.
 */
export const MAX_RECIPIENTS = 500;
/** A feed is trimmed back to the cap only once it is this far past it (hysteresis). */
export const TRIM_MARGIN = 50;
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
  /** Members who can be notified (not disabled), in join order, with their roles (tenant scope). */
  members: (workspaceId: string) => Promise<Recipient[]>;
  /** Cluster-wide signal bus: read receipts reach the member's streams on every instance. */
  publish?: (event: SystemEvent) => Promise<void>;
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

const ROLE_ORDER: Readonly<Record<Role, number>> = { owner: 0, admin: 1, agent: 2, viewer: 3 };

/**
 * The cap rule for very large teams: the ticket's assignee first, then owners, admins, agents and
 * viewers, each group in the members' order (join order). Stable, so it never reshuffles.
 */
export function capRecipients(
  recipients: readonly Recipient[],
  assigneeId: string | null,
  max = MAX_RECIPIENTS,
): Recipient[] {
  if (recipients.length <= max) return [...recipients];
  const rank = (r: Recipient) => (r.userId === assigneeId ? -1 : ROLE_ORDER[r.role]);
  return recipients
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
    .slice(0, max)
    .map(({ r }) => r);
}

const AI_HELD = new Set(['ai_active', 'ai_resolved']);

/** Whether the ticket's current state still makes the event worth telling (AI hold, reassigned). */
function stillNews(p: FanoutPayload, ticket: TicketDoc): boolean {
  const aiState = ticket.aiChat?.state ?? null;
  if (p.kind === 'ticket_created' && aiState === 'ai_active') return false;
  if (p.kind === 'customer_reply' && aiState && AI_HELD.has(aiState)) return false;
  if (p.kind === 'ticket_assigned' && ticket.assigneeId !== p.assigneeId) return false;
  return true;
}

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
        // Own lane and runner slot: a fan-out burst never queues ahead of mail.send.
        priorityClass: 'notify',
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
    const ticket = await this.liveTicket(workspaceId, p.ticketId);
    // Deleted, purged or merged away meanwhile: nothing to tell anyone.
    if (!ticket || !stillNews(p, ticket)) return 0;

    const members = await this.deps.members(workspaceId);
    const byId = new Map(members.map((m) => [m.userId, m]));
    let recipients = selectRecipients(p, ticket.assigneeId, members);
    if (recipients.length > MAX_RECIPIENTS) {
      this.log.warn(
        { workspaceId, members: recipients.length, max: MAX_RECIPIENTS },
        'notification recipients capped',
      );
      recipients = capRecipients(recipients, ticket.assigneeId);
    }
    if (recipients.length === 0) return 0;

    const actorLabel =
      p.kind === 'ticket_assigned'
        ? this.memberActorLabel(p, byId)
        : clip(customerLabel(ticket), NOTIFICATION_LIMITS.actorLabel);
    const sourceKey = `seq:${String(p.seq)}`;
    const created = await runOutboxTransaction(
      this.deps.connection,
      this.deps.queue,
      async (tx) => {
        // Re-read inside the transaction (snapshot): a ticket trashed, purged or merged since the
        // first read is never announced, and its subject is never written.
        const current = await this.liveTicket(workspaceId, p.ticketId, tx.session);
        if (!current || !stillNews(p, current)) return [];
        const common: Omit<Notification, 'id' | 'readAt'> = {
          type: p.kind,
          ticketId: p.ticketId,
          ticketNumber: current.number,
          subject: clip(current.subject, NOTIFICATION_LIMITS.subject),
          snippet:
            p.kind === 'ticket_created' || p.kind === 'customer_reply'
              ? clip(p.preview ?? '', NOTIFICATION_LIMITS.snippet)
              : '',
          actorLabel,
          slaKind: p.kind === 'sla_breached' ? p.slaKind : null,
          handoverReason: p.kind === 'ai_handover' ? p.handoverReason : null,
          createdAt: p.at,
        };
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
    if (created.result.length === 0) return 0;
    const kept = await this.settle(workspaceId, p, sourceKey, created.result);
    await this.trim(workspaceId, kept);
    return kept.length;
  }

  /** The ticket if it still exists, is not in the trash and was not merged away. */
  private async liveTicket(
    workspaceId: string,
    ticketId: string,
    session?: ClientSession,
  ): Promise<TicketDoc | null> {
    const q = ticketingModels(this.deps.connection).tickets.findOne({
      workspaceId,
      _id: op({ $eq: new mongoose.Types.ObjectId(ticketId) }),
      deletedAt: null,
    });
    if (session) q.session(session);
    const ticket = await q.lean<TicketDoc>().exec();
    return ticket && !ticket.mergedIntoId ? ticket : null;
  }

  /**
   * After the commit: a ticket purge (which trashes first, then deletes the notifications) or a
   * member removal (MySQL first, then `forgetMember`) that raced this job is seen here, so what
   * it erased is never re-created. Returns the recipients whose notification stays.
   */
  private async settle(
    workspaceId: string,
    p: FanoutPayload,
    sourceKey: string,
    written: readonly string[],
  ): Promise<string[]> {
    const ticket = await this.liveTicket(workspaceId, p.ticketId);
    const current = ticket
      ? new Set((await this.deps.members(workspaceId)).map((m) => m.userId))
      : null;
    const kept = current ? written.filter((u) => current.has(u)) : [];
    const gone = written.filter((u) => !kept.includes(u));
    if (gone.length > 0) {
      await this.model()
        .deleteMany({ workspaceId, userId: op({ $in: gone }), sourceKey })
        .exec();
      this.log.info(
        { workspaceId, removed: gone.length, reason: ticket ? 'member_removed' : 'ticket_gone' },
        'notifications withdrawn after a concurrent erasure',
      );
    }
    return kept;
  }

  private memberActorLabel(p: FanoutPayload, byId: Map<string, Recipient>): string {
    if (p.actorType === 'api_key') return 'An integration';
    if (p.actorType === 'system' || !p.actorId) return 'Resolve';
    const name = byId.get(p.actorId)?.displayName.trim() ?? '';
    return clip(name === '' ? 'A teammate' : name, NOTIFICATION_LIMITS.actorLabel);
  }

  /**
   * Keeps each member's newest NOTIFICATION_CAP_PER_USER notifications in this workspace, with
   * hysteresis: only feeds past the cap plus TRIM_MARGIN are cut, back to the cap. A constant
   * number of round trips however many recipients: one covered count and, only when a feed is
   * over, one boundary query and one bulk write (one bounded `deleteMany` per member).
   */
  async trim(workspaceId: string, userIds: readonly string[]): Promise<number> {
    if (userIds.length === 0) return 0;
    const over = await this.model()
      .aggregate<{ _id: string }>([
        { $match: { workspaceId, userId: op({ $in: [...userIds] }) } },
        { $group: { _id: '$userId', n: { $sum: 1 } } },
        { $match: { n: op({ $gt: NOTIFICATION_CAP_PER_USER + TRIM_MARGIN }) } },
      ])
      .exec();
    if (over.length === 0) return 0;
    const bounds = await this.model()
      .aggregate<{ _id: string; boundary: mongoose.Types.ObjectId }>([
        { $match: { workspaceId, userId: op({ $in: over.map((o) => o._id) }) } },
        { $sort: { userId: 1, _id: -1 } },
        {
          $group: {
            _id: '$userId',
            keep: { $firstN: { input: '$_id', n: NOTIFICATION_CAP_PER_USER } },
          },
        },
        { $project: { boundary: { $arrayElemAt: ['$keep', -1] } } },
      ])
      .exec();
    if (bounds.length === 0) return 0;
    const r = await this.model().bulkWrite(
      bounds.map((b) => ({
        deleteMany: { filter: { workspaceId, userId: b._id, _id: op({ $lt: b.boundary }) } },
      })),
      { ordered: false },
    );
    return r.deletedCount;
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
    const own = { workspaceId: ws, userId, _id: op({ $eq: new mongoose.Types.ObjectId(id) }) };
    // A plain conditional update: read state is the member's own, so it takes no workspace
    // transaction and no seq, and never contends with ticket writes on the event counter.
    const doc = await this.model()
      .findOneAndUpdate(
        { ...own, readAt: null },
        { $set: { readAt: this.deps.clock.now() } },
        { new: true },
      )
      .lean<NotificationDoc>()
      .exec();
    if (doc) {
      const unreadCount = await this.unread(ws, userId);
      await this.publishRead(ws, userId, {
        scope: 'one',
        id,
        ticketId: String(doc.ticketId),
        unreadCount,
      });
      return { notification: toNotification(doc), unreadCount };
    }
    // Already read, or not this member's: another member's id is a plain 404.
    const read = await this.model().findOne(own).lean<NotificationDoc>().exec();
    if (!read) throw AppError.notFound('Notification not found');
    return { notification: toNotification(read), unreadCount: await this.unread(ws, userId) };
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
    const r = await this.model()
      .updateMany(
        { workspaceId: ws, userId, readAt: null, ...ticketFilter },
        { $set: { readAt: this.deps.clock.now() } },
      )
      .exec();
    const unreadCount = await this.unread(ws, userId);
    if (r.modifiedCount > 0) {
      await this.publishRead(ws, userId, {
        scope: ticketId ? 'ticket' : 'all',
        id: null,
        ticketId,
        unreadCount,
      });
    }
    return { updated: r.modifiedCount, unreadCount };
  }

  /**
   * The member's other tabs and devices hear of it through the system event bus (every instance)
   * as an off-log frame on their own streams. Best effort: the client's reconcile heals a loss.
   */
  private async publishRead(
    workspaceId: string,
    userId: string,
    change: NotificationReadEvent,
  ): Promise<void> {
    if (!this.deps.publish) return;
    try {
      await this.deps.publish({ type: 'notification.read', workspaceId, userId, change });
    } catch (err) {
      this.log.warn({ err, workspaceId }, 'notification read receipt not published');
    }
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
