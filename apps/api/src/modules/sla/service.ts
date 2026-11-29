import {
  TICKET_PRIORITIES,
  type SlaPolicy,
  type SlaPolicyListResponse,
  type TicketPriority,
  type UpsertSlaPolicyRequest,
} from '@resolve/shared';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { ulid } from '../../infra/ids.js';
import type { Database } from '../../infra/mysql/db.js';
import { withTransaction } from '../../infra/mysql/transactions.js';
import { actorOf, type AuditService } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import { sseActorOf, type RealtimePublisher } from '../realtime/publisher.js';
import { slaRepository as repo, type SlaPolicyRow } from './repository.js';

export interface SlaTargets {
  firstResponseMins: number;
  resolutionMins: number;
}

const rank = (p: TicketPriority) => TICKET_PRIORITIES.indexOf(p);

function toPolicy(r: SlaPolicyRow): SlaPolicy {
  return {
    priority: r.priority,
    firstResponseMins: r.first_response_mins,
    resolutionMins: r.resolution_mins,
    updatedAt: r.updated_at.toISOString(),
  };
}

/** SLA policies (MySQL, one per priority) and the targets tickets start their timers from. */
export class SlaService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly realtime: RealtimePublisher,
    private readonly logger: Logger,
  ) {}

  async list(ctx: TenantContext): Promise<SlaPolicyListResponse> {
    const rows = await repo.list(this.db, ctx.workspaceId);
    return { policies: rows.sort((a, b) => rank(a.priority) - rank(b.priority)).map(toPolicy) };
  }

  async upsert(
    ctx: TenantContext,
    priority: TicketPriority,
    input: UpsertSlaPolicyRequest,
  ): Promise<SlaPolicy> {
    await withTransaction(this.db, async (trx) => {
      await repo.upsert(trx, {
        id: ulid(),
        workspace_id: ctx.workspaceId,
        priority,
        first_response_mins: input.firstResponseMins,
        resolution_mins: input.resolutionMins,
        now: new Date(),
      });
      await this.audit.record(
        {
          action: 'sla_policy.updated',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'sla_policy', id: priority },
          meta: { ...input },
          request: ctx.meta,
        },
        trx,
      );
    });
    await this.announce(ctx, priority);
    const row = await repo.find(this.db, ctx.workspaceId, priority);
    if (!row) throw new Error('sla policy vanished after upsert');
    return toPolicy(row);
  }

  async delete(ctx: TenantContext, priority: TicketPriority): Promise<void> {
    const deleted = await withTransaction(this.db, async (trx) => {
      const done = await repo.delete(trx, ctx.workspaceId, priority);
      if (done) {
        await this.audit.record(
          {
            action: 'sla_policy.deleted',
            workspaceId: ctx.workspaceId,
            actor: actorOf(ctx.principal),
            target: { type: 'sla_policy', id: priority },
            request: ctx.meta,
          },
          trx,
        );
      }
      return done;
    });
    if (!deleted) throw AppError.notFound('No SLA policy for that priority');
    await this.announce(ctx, priority);
  }

  /** Targets for a priority in the current workspace scope; null when no policy exists. */
  async targetsFor(workspaceId: string, priority: TicketPriority): Promise<SlaTargets | null> {
    const row = await repo.find(this.db, workspaceId, priority);
    return row
      ? { firstResponseMins: row.first_response_mins, resolutionMins: row.resolution_mins }
      : null;
  }

  private async announce(ctx: TenantContext, priority: TicketPriority): Promise<void> {
    try {
      await this.realtime.publish('sla_policy.changed', { priority }, sseActorOf(ctx.principal));
    } catch (err) {
      this.logger.error(
        { err, priority },
        'sla policy change committed but its event was not published',
      );
    }
  }
}
