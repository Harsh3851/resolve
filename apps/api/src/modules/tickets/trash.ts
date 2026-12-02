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
import { toTicket } from './mapping.js';
import { decodeCursor, encodeCursor, ticketsRepository, toObjectId } from './repository.js';
import { AUDIT_RECORD_JOB } from './service.js';
import { slaJobs } from './sla-timers.js';

/*
 * Per-ticket delete with a trash (T4). Deleting moves a ticket to the trash: every normal read
 * stops seeing it at once (repositories match `deletedAt: null`), realtime clients drop it and
 * webhook receivers get `ticket.deleted`. It can be restored for TICKET_TRASH_DAYS; after that the
 * daily retention sweep purges it, or an owner/admin purges it at once ("Delete permanently now",
 * erasure requests). Delete, restore and purge are audited.
 *
 * Inbound mail that threads to a deleted ticket (headers or reply token) never brings it back:
 * the lookup does not see it, so the mail opens a new ticket. Widget visitors are detached from
 * a deleted conversation, so their next message also opens a new one.
 */

const DAY = 86_400_000;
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
}

interface Actor {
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
    const deleted = await this.tx(async (tx) => {
      const r = this.repo(ws);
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
    const restored = await this.tx(async (tx) => {
      const now = this.now();
      const t = await this.repo(ws).restoreTicket(
        id,
        new Date(now.getTime() - this.graceMs),
        now,
        tx.session,
      );
      if (!t) return null;
      const ticket = toTicket(t);
      tx.emit('ticket.restored', { ticket }, actor.sse);
      this.audit(tx, ws, actor, 'ticket.restored', ticketId, { number: t.number });
      // Breach checks that ran while it was deleted found nothing; deadlines still running (or
      // already passed) get their check again, so a breach is still recorded.
      for (const job of slaJobs(ws, ticketId, t)) tx.enqueue(job);
      return ticket;
    });
    if (!restored) throw notFound();
    return restored;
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
    await this.purge(ctx.workspaceId, id, actorOf(ctx), 'manual');
  }

  private async purge(
    workspaceId: WorkspaceId,
    id: ObjectId,
    actor: Actor,
    trigger: 'manual' | 'retention',
  ): Promise<TicketPurgeResult | null> {
    const claimed = await this.repo(workspaceId).claimPurge(id, this.now());
    if (!claimed) return null;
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
        if (r) purged++;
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
