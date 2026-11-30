import {
  CONTRACTS,
  type QuarantineListResponse,
  type ReleaseQuarantineResponse,
} from '@resolve/shared';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { Clock } from '../../infra/clock.js';
import type { InboundQuarantineStore } from '../../infra/mail/quarantine-store.js';
import type { TenantContext } from '../context.js';
import type { TicketsService } from '../tickets/service.js';
import { deserialiseInbound } from './email.js';
import { replyTokenIn } from './filters.js';

/**
 * Admin view and release of inbound mail held back by a flood cap (re-review RM1). A release
 * ingests the stored (normalised) mail through the tickets service with the caps bypassed and the
 * `throttled` receipt removed; its original sender verdict is kept.
 */
export class QuarantineService {
  constructor(
    private readonly deps: {
      store: InboundQuarantineStore;
      tickets: TicketsService;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  async list(
    ctx: TenantContext,
    query: { limit: number; before?: string | undefined },
  ): Promise<QuarantineListResponse> {
    const { entries, summary } = await this.deps.store.list(ctx.workspaceId, {
      limit: query.limit,
      ...(query.before ? { before: new Date(query.before) } : {}),
    });
    return {
      entries: entries.map((e) => ({
        ...e,
        releasedAt: e.releasedAt?.toISOString() ?? null,
        createdAt: e.createdAt.toISOString(),
      })),
      summarised: summary.summarised,
    };
  }

  async release(ctx: TenantContext, id: string): Promise<ReleaseQuarantineResponse> {
    const ws = ctx.workspaceId;
    const claimed = await this.deps.store.claimForRelease(ws, id, this.deps.clock.now());
    if (!claimed) {
      throw new AppError(
        409,
        'CONFLICT',
        'This message cannot be released (released already or not kept)',
      );
    }
    const email = deserialiseInbound(claimed.email);
    if (!email || !claimed.channelId) {
      await this.deps.store.finishRelease(ws, id, null);
      throw new AppError(409, 'CONFLICT', 'This message cannot be released (content unreadable)');
    }
    try {
      const outcome = await this.deps.tickets.ingestInbound(
        ws,
        claimed.channelId,
        email,
        replyTokenIn(email),
        claimed.senderVerified,
        { release: true },
      );
      const ticketId = outcome.status === 'accepted' ? (outcome.ticketId ?? null) : null;
      await this.deps.store.finishRelease(ws, id, { ticketId });
      this.deps.logger.info(
        { workspaceId: ws, quarantineId: id, status: outcome.status },
        'quarantined inbound mail released',
      );
      return { status: outcome.status === 'accepted' ? 'accepted' : 'duplicate', ticketId };
    } catch (err) {
      await this.deps.store.finishRelease(ws, id, null);
      throw err;
    }
  }
}

export function registerQuarantineRoutes(bind: Bind, quarantine: QuarantineService): void {
  bind(CONTRACTS.listInboundQuarantine, [], async ({ query }, _req, res) => {
    res.set('Cache-Control', 'no-store').json(await quarantine.list(tenantContext(res), query));
  });

  bind(CONTRACTS.releaseInboundQuarantine, [], async ({ params }, _req, res) => {
    res.json(await quarantine.release(tenantContext(res), params.quarantineId));
  });
}
