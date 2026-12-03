import {
  TICKET_TRASH_DAYS,
  type AuditAction,
  type BulkDeleteTicketsRequest,
  type BulkDeleteTicketsResponse,
  type SseActor,
  type Ticket,
  type TicketDeleteReason,
  type TicketTrashQuery,
  type TicketTrashResponse,
  type TrashedTicket,
} from '@resolve/shared';
import type mongoose from 'mongoose';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { ulid } from '../../infra/ids.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import type { TicketDoc } from '../../infra/mongo/models/ticketing.js';
import {
  runOutboxTransaction,
  TransactionConflictError,
  type OutboxTx,
} from '../../infra/mongo/outbox.js';
import {
  purgeTicketData,
  ticketsDueForPurge,
  type TicketPurgeResult,
} from '../../infra/retention/ticket-purge.js';
import { runInTenant, toWorkspaceId, type WorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditRecord } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import { sseActorOf, SYSTEM_ACTOR } from '../realtime/publisher.js';
import { toMessage, toTicket } from './mapping.js';
import { decodeCursor, encodeCursor, ticketsRepository, toObjectId } from './repository.js';
import { AUDIT_RECORD_JOB, DELIVERY_HELD_TICKET_DELETED, MAIL_SEND_JOB } from './service.js';
import { slaJobs } from './sla-timers.js';

/*
 * Per-ticket delete with a trash (T4). Deleting moves a ticket to the trash: every normal read
 * stops seeing it at once (repositories match `deletedAt: null`), realtime clients drop it and
 * webhook receivers get `ticket.deleted` (and `ticket.restored` if it comes back). It can be
 * restored for TICKET_TRASH_DAYS; after that the daily retention sweep purges it, or an
 * owner/admin purges it at once ("Delete permanently now", erasure requests). Delete, restore and
 * purge are audited.
 *
 * Inbound mail that threads to a deleted ticket (headers or reply token) never brings it back:
 * the lookup does not see it, so the mail opens a new ticket. Widget visitors are detached from
 * a deleted conversation, so their next message meanwhile opens a new one; a restore re-links a
 * visitor who has not. Replies still queued when the ticket was deleted are held as failed (the
 * mail job finds the ticket in the trash) and queued again by the restore.
 */

const DAY = 86_400_000;
/**
 * A purge holds its ticket this long; a second purge (a double click, a parallel request, the
 * retention sweep) is refused meanwhile. A purge that crashed is taken over after it.
 */
export const PURGE_LEASE_MS = 15 * 60_000;
type ObjectId = mongoose.Types.ObjectId;

export interface TicketTrashDeps {
  connection: Connection;
  jobs: JobQueue;
  clock: Clock;
  logger: Logger;
  /** Resolves once collections and indexes exist. */
  ready?: () => Promise<void>;
  /** Restore window in days (default TICKET_TRASH_DAYS). */
  graceDays?: number;
  /** Detaches widget visitors from deleted conversations (widget module); best effort. */
  onTicketsDeleted?: (workspaceId: WorkspaceId, ticketIds: readonly string[]) => Promise<void>;
  /**
   * Re-links the widget visitor of a restored conversation (widget module; best effort): the
   * visitor gets the thread back unless they started a new conversation meanwhile.
   */
  onTicketRestored?: (workspaceId: WorkspaceId, ticketId: string) => Promise<void>;
  /** Attempts of a re-queued reply (same as a new reply). */
  mailMaxAttempts?: number;
  /**
   * AI-first chats (ADR-0019, tickets service): takes over the chats among `tickets` the AI is
   * answering (read before the transaction) inside the delete or restore transaction; returns
   * the tickets it took over. Without it AI state is left as it is.
   */
  aiTakeover?: (
    workspaceId: WorkspaceId,
    tickets: readonly TicketDoc[],
  ) => Promise<(tx: OutboxTx, actor: Actor) => Promise<Map<string, TicketDoc>>>;
}

export interface Actor {
  sse: SseActor;
  audit: AuditRecord['actor'];
  userId: string | null;
  ctx: TenantContext | null;
}

const actorOf = (ctx: TenantContext): Actor => ({
  sse: sseActorOf(ctx.principal),
  audit:
    ctx.principal.kind === 'user'
      ? { type: 'user', id: ctx.principal.userId }
      : { type: 'api_key', id: ctx.principal.keyId },
  userId: ctx.principal.kind === 'user' ? ctx.principal.userId : null,
  ctx,
});

const SYSTEM: Actor = { sse: SYSTEM_ACTOR, audit: { type: 'system' }, userId: null, ctx: null };

const notFound = () => AppError.notFound('Ticket not found');

export class TicketTrashService {
  constructor(private readonly deps: TicketTrashDeps) {}

  private get graceMs(): number {
    return (this.deps.graceDays ?? TICKET_TRASH_DAYS) * DAY;
  }

  private repo(workspaceId: string) {
    return ticketsRepository(this.deps.connection, workspaceId);
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  private parseId(id: string): ObjectId {
    return toObjectId(id);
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

  /** Audit entries for Mongo changes are relayed to MySQL by a job in the same transaction. */
  private audit(
    tx: OutboxTx,
    workspaceId: string,
    actor: Actor,
    action: AuditAction,
    targetId: string,
    meta: Record<string, unknown>,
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
      maxAttempts: 1_000,
      ...(actor.ctx?.meta.requestId ? { requestId: actor.ctx.meta.requestId } : {}),
    });
  }

  private toTrashed(t: TicketDoc): TrashedTicket {
    const deletedAt = t.deletedAt ?? this.now();
    return {
      ticket: toTicket(t),
      deletion: {
        deletedAt: deletedAt.toISOString(),
        deletedBy: t.deletedBy ?? null,
        reason: t.deleteReason ?? 'deleted',
        purgeAfter: new Date(deletedAt.getTime() + this.graceMs).toISOString(),
      },
    };
  }

  /** Soft-deletes the live tickets among `ids` in one transaction; returns those it deleted. */
  private async softDelete(
    ctx: TenantContext,
    ids: readonly ObjectId[],
    reason: TicketDeleteReason,
  ): Promise<TicketDoc[]> {
    const ws = ctx.workspaceId;
    const actor = actorOf(ctx);
    // A chat the AI is answering is taken over first: the AI stops answering a deleted
    // conversation, and a restore brings back a chat people handle.
    const takeOver = await this.deps.aiTakeover?.(ws, await this.repo(ws).findTickets(ids));
    const deleted = await this.tx(async (tx) => {
      const r = this.repo(ws);
      await takeOver?.(tx, actor);
      const now = this.now();
      const out: TicketDoc[] = [];
      for (const id of ids) {
        const t = await r.softDeleteTicket(
          id,
          { deletedAt: now, deletedBy: actor.userId, deleteReason: reason },
          tx.session,
        );
        if (!t) continue;
        out.push(t);
        const ticketId = String(t._id);
        tx.emit(
          'ticket.deleted',
          { ticketId, number: t.number, reason, deletedAt: now.toISOString() },
          actor.sse,
        );
        this.audit(tx, ws, actor, 'ticket.deleted', ticketId, { number: t.number, reason });
      }
      return out;
    });
    if (deleted.length > 0 && this.deps.onTicketsDeleted) {
      try {
        await this.deps.onTicketsDeleted(
          ws,
          deleted.map((t) => String(t._id)),
        );
      } catch (err) {
        this.deps.logger.warn({ err, workspaceId: ws }, 'widget visitors not detached');
      }
    }
    return deleted;
  }

  async delete(
    ctx: TenantContext,
    ticketId: string,
    reason: TicketDeleteReason,
  ): Promise<TrashedTicket> {
    const [t] = await this.softDelete(ctx, [this.parseId(ticketId)], reason);
    if (!t) throw notFound();
    return this.toTrashed(t);
  }

  async bulkDelete(
    ctx: TenantContext,
    input: BulkDeleteTicketsRequest,
  ): Promise<BulkDeleteTicketsResponse> {
    const deleted = await this.softDelete(
      ctx,
      input.ticketIds.map((id) => this.parseId(id)),
      input.reason,
    );
    const done = new Set(deleted.map((t) => String(t._id)));
    return {
      results: input.ticketIds.map((id) => ({
        id,
        outcome: done.has(id) ? ('deleted' as const) : ('not_found' as const),
      })),
    };
  }

  async list(ctx: TenantContext, query: TicketTrashQuery): Promise<TicketTrashResponse> {
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'query.cursor', message: 'invalid cursor' },
      ]);
    }
    const rows = await this.repo(ctx.workspaceId).listTrash(
      new Date(this.now().getTime() - this.graceMs),
      cursor ? { deletedAt: new Date(cursor.value), id: this.parseId(cursor.id) } : null,
      query.limit + 1,
    );
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      tickets: page.map((t) => this.toTrashed(t)),
      nextCursor:
        rows.length > query.limit && last?.deletedAt
          ? encodeCursor(last.deletedAt.getTime(), String(last._id))
          : null,
    };
  }

  /** Brings a ticket back from the trash (within the restore window) and re-arms its SLA timers. */
  async restore(ctx: TenantContext, ticketId: string): Promise<Ticket> {
    const ws = ctx.workspaceId;
    const actor = actorOf(ctx);
    const id = this.parseId(ticketId);
    // Deletion takes AI-active chats over; one deleted before that comes back with people too.
    const trashed = await this.repo(ws).findTrashedTicket(id);
    const takeOver = trashed ? await this.deps.aiTakeover?.(ws, [trashed]) : undefined;
    const restored = await this.tx(async (tx) => {
      const now = this.now();
      const back = await this.repo(ws).restoreTicket(
        id,
        new Date(now.getTime() - this.graceMs),
        now,
        tx.session,
      );
      if (!back) return null;
      const t = (await takeOver?.(tx, actor))?.get(String(id)) ?? back;
      const ticket = toTicket(t);
      tx.emit('ticket.restored', { ticket }, actor.sse);
      this.audit(tx, ws, actor, 'ticket.restored', ticketId, { number: t.number });
      // Breach checks that ran while it was deleted found nothing; deadlines still running (or
      // already passed) get their check again, so a breach is still recorded. A check that ran
      // in the trash is kept as done for a day under the same key: it is queued again (a plain
      // enqueue would be a no-op).
      for (const job of slaJobs(ws, ticketId, t)) {
        const key = job.idempotencyKey;
        if (!key || !(await this.deps.jobs.requeue(key, ws, tx.session))) tx.enqueue(job);
      }
      await this.requeueHeldReplies(tx, ws, t._id, actor);
      return ticket;
    });
    if (!restored) throw notFound();
    if (this.deps.onTicketRestored) {
      try {
        await this.deps.onTicketRestored(ws, ticketId);
      } catch (err) {
        this.deps.logger.warn({ err, workspaceId: ws, ticketId }, 'widget visitor not re-linked');
      }
    }
    return restored;
  }

  /** Replies held because the ticket was deleted before they were sent go out again. */
  private async requeueHeldReplies(
    tx: OutboxTx,
    workspaceId: WorkspaceId,
    ticketId: ObjectId,
    actor: Actor,
  ): Promise<void> {
    const r = this.repo(workspaceId);
    for (const m of await r.heldReplies(ticketId, DELIVERY_HELD_TICKET_DELETED, tx.session)) {
      const updated = await r.updateMessage(
        m._id,
        { $set: { 'delivery.status': 'queued', 'delivery.lastError': null } },
        tx.session,
      );
      const delivery = updated ? toMessage(updated).delivery : null;
      if (!delivery) continue;
      const messageId = String(m._id);
      const key = `mail:${messageId}`;
      if (!(await this.deps.jobs.requeue(key, workspaceId, tx.session))) {
        tx.enqueue({
          type: MAIL_SEND_JOB,
          workspaceId,
          payload: { messageId },
          idempotencyKey: key,
          ...(this.deps.mailMaxAttempts ? { maxAttempts: this.deps.mailMaxAttempts } : {}),
        });
      }
      tx.emit('message.updated', { ticketId: String(ticketId), messageId, delivery }, actor.sse);
    }
  }

  /**
   * "Delete permanently now": purges a ticket that is in the trash once the caller typed its
   * number. 404 when it is not in the trash (live tickets must be deleted first).
   */
  async purgeNow(ctx: TenantContext, ticketId: string, confirmNumber: number): Promise<void> {
    const id = this.parseId(ticketId);
    const t = await this.repo(ctx.workspaceId).findTrashedTicket(id);
    if (!t) throw notFound();
    if (t.number !== confirmNumber) {
      throw AppError.withReason(
        400,
        'BAD_REQUEST',
        'CONFIRMATION_MISMATCH',
        'Type the ticket number exactly to confirm',
      );
    }
    const claimed = await this.purge(ctx.workspaceId, id, actorOf(ctx), 'manual');
    if (claimed === 'busy') {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'PURGE_IN_PROGRESS',
        'This ticket is already being deleted permanently',
      );
    }
  }

  private async purge(
    workspaceId: WorkspaceId,
    id: ObjectId,
    actor: Actor,
    trigger: 'manual' | 'retention',
  ): Promise<TicketPurgeResult | 'busy' | null> {
    const claimed = await this.repo(workspaceId).claimPurge(id, this.now(), PURGE_LEASE_MS);
    if (!claimed) {
      // Still in the trash: another purge holds it. Gone: nothing to do.
      return (await this.repo(workspaceId).findTrashedTicket(id)) ? 'busy' : null;
    }
    const ticketId = String(id);
    const result = await purgeTicketData(
      this.deps.connection,
      workspaceId,
      ticketId,
      this.deps.logger,
    );
    if (!result.purged) return null;
    await this.tx((tx) => {
      this.audit(tx, workspaceId, actor, 'ticket.purged', ticketId, {
        number: claimed.number,
        trigger,
        documents: Object.values(result.removed).reduce((a, b) => a + b, 0),
      });
      return Promise.resolve();
    });
    return result;
  }

  /**
   * Retention sweep (daily, every workspace): purges tickets deleted before `deletedBefore`
   * (default: the restore window ago). Returns how many were purged; failures are logged and
   * retried on the next run.
   */
  async purgeExpired(deletedBefore?: Date, batch = 200): Promise<number> {
    await this.deps.ready?.();
    const before = deletedBefore ?? new Date(this.now().getTime() - this.graceMs);
    let purged = 0;
    for (const due of await ticketsDueForPurge(this.deps.connection, before, batch)) {
      const workspaceId = toWorkspaceId(due.workspaceId);
      try {
        const r = await runInTenant({ workspaceId }, () =>
          this.purge(workspaceId, this.parseId(due.ticketId), SYSTEM, 'retention'),
        );
        if (r && r !== 'busy') purged++;
      } catch (err) {
        this.deps.logger.error(
          { err, workspaceId, ticketId: due.ticketId },
          'ticket purge failed; retried on the next run',
        );
      }
    }
    return purged;
  }
}
