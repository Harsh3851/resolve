import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { MysqlDb } from '../mysql/db.js';
import { runAsSystem } from '../tenancy/context.js';
import { purgeWorkspace, workspacesDueForPurge } from './purge.js';

/*
 * Daily retention sweep (release security RS-M3, docs/legal retention table):
 *
 * - soft-deleted workspaces are purged once their grace period ends (default 30 days, so an
 *   owner who deleted by mistake can ask for a restore);
 * - refresh tokens (IP, user agent) 30 days after they expired or were revoked (Phase 2 L9);
 * - email tokens 7 days after they were used or expired (Phase 2 L9);
 * - dead jobs 30 days after they finished (done jobs already expire after 1 day by TTL);
 * - deleted tickets once their 30-day restore window ends (per-ticket trash, T4: the tickets
 *   module purges each ticket with everything tied to it, `purgeTrashedTickets`);
 * - attachment files whose message never committed (ADR-0022, `sweepAttachmentOrphans`).
 *
 * Collections with their own TTL indexes are not swept here: AI call logs (90 days), AI cache
 * (7 days), quarantined mail (7 days), outbox events, webhook deliveries (30 days), inbound
 * receipts (30 days). Demo workspaces are deleted by the demo sweeper. The audit log (400 days)
 * is pruned by the migration user, outside the API (least privilege, RS-M4).
 */

export interface RetentionPolicy {
  workspaceGraceDays: number;
  /** Restore window of deleted tickets (the trash). */
  ticketGraceDays: number;
  refreshTokenDays: number;
  emailTokenDays: number;
  deadJobDays: number;
  /** Workspaces purged per run (each purge is a few deletes per collection). */
  purgeBatch: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  workspaceGraceDays: 30,
  ticketGraceDays: 30,
  refreshTokenDays: 30,
  emailTokenDays: 7,
  deadJobDays: 30,
  purgeBatch: 20,
};

const DAY = 86_400_000;

export interface RetentionRun {
  purgedWorkspaces: string[];
  /** Tickets purged after their restore window (0 when no ticket purger is wired). */
  purgedTickets: number;
  /** Orphaned attachment files removed (0 when no attachment store is wired). */
  attachmentOrphans: number;
  refreshTokens: number;
  emailTokens: number;
  deadJobs: number;
}

export class RetentionSweeper {
  private readonly policy: RetentionPolicy;
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private readonly deps: {
      connection: Connection;
      db: MysqlDb;
      logger: Logger;
      /** Called after a workspace is purged (caches, storage tier). */
      onPurged?: (workspaceId: string) => void;
      /** Purges tickets deleted before the date (per-ticket trash); returns how many. */
      purgeTrashedTickets?: (deletedBefore: Date) => Promise<number>;
      /** Removes attachment files whose message never committed (ADR-0022); returns how many. */
      sweepAttachmentOrphans?: (now: Date) => Promise<number>;
      /** Storage ledger of a purged workspace, bytes back to its owner (purgeWorkspace). */
      forgetStorage?: (workspaceId: string) => Promise<void>;
      now?: () => Date;
    },
    policy: Partial<RetentionPolicy> = {},
  ) {
    this.policy = { ...DEFAULT_RETENTION, ...policy };
  }

  async runOnce(): Promise<RetentionRun> {
    const now = (this.deps.now ?? (() => new Date()))().getTime();
    const p = this.policy;
    const { db, connection, logger } = this.deps;
    const result: RetentionRun = {
      purgedWorkspaces: [],
      purgedTickets: 0,
      attachmentOrphans: 0,
      refreshTokens: 0,
      emailTokens: 0,
      deadJobs: 0,
    };

    for (const ws of await workspacesDueForPurge(
      db,
      new Date(now - p.workspaceGraceDays * DAY),
      p.purgeBatch,
    )) {
      try {
        await purgeWorkspace(connection, db, ws, logger, {
          ...(this.deps.forgetStorage ? { forgetStorage: this.deps.forgetStorage } : {}),
        });
        result.purgedWorkspaces.push(ws);
        this.deps.onPurged?.(ws);
      } catch (err) {
        logger.error({ err, workspaceId: ws }, 'workspace purge failed; retried on the next run');
      }
    }

    if (this.deps.purgeTrashedTickets) {
      try {
        result.purgedTickets = await this.deps.purgeTrashedTickets(
          new Date(now - p.ticketGraceDays * DAY),
        );
      } catch (err) {
        logger.error({ err }, 'ticket trash purge failed; retried on the next run');
      }
    }

    if (this.deps.sweepAttachmentOrphans) {
      try {
        result.attachmentOrphans = await this.deps.sweepAttachmentOrphans(new Date(now));
      } catch (err) {
        logger.error({ err }, 'attachment orphan sweep failed; retried on the next run');
      }
    }

    await runAsSystem('retention: expired session and email tokens', async () => {
      const tokenCutoff = new Date(now - p.refreshTokenDays * DAY);
      const r = await db
        .deleteFrom('refresh_tokens')
        .where((eb) =>
          eb.or([
            eb('refresh_tokens.expires_at', '<', tokenCutoff),
            eb('refresh_tokens.revoked_at', '<', tokenCutoff),
          ]),
        )
        .executeTakeFirst();
      result.refreshTokens = Number(r.numDeletedRows);
      const emailCutoff = new Date(now - p.emailTokenDays * DAY);
      const e = await db
        .deleteFrom('email_tokens')
        .where((eb) =>
          eb.or([
            eb('email_tokens.expires_at', '<', emailCutoff),
            eb('email_tokens.used_at', '<', emailCutoff),
          ]),
        )
        .executeTakeFirst();
      result.emailTokens = Number(e.numDeletedRows);
    });

    const mongo = connection.db;
    if (mongo) {
      const jobs = await mongo.collection('jobs').deleteMany({
        status: 'dead',
        finishedAt: { $lt: new Date(now - p.deadJobDays * DAY) },
      });
      result.deadJobs = jobs.deletedCount;
    }

    logger.info(
      {
        purgedWorkspaces: result.purgedWorkspaces.length,
        purgedTickets: result.purgedTickets,
        refreshTokens: result.refreshTokens,
        emailTokens: result.emailTokens,
        deadJobs: result.deadJobs,
      },
      'retention sweep finished',
    );
    return result;
  }

  /** First run 15 minutes after start, then daily. Overlapping runs are skipped. */
  start(intervalMs = DAY): void {
    const run = () => {
      if (this.running) return;
      this.running = true;
      this.runOnce()
        .catch((err: unknown) => {
          this.deps.logger.error({ err }, 'retention sweep failed');
        })
        .finally(() => {
          this.running = false;
        });
    };
    const first = setTimeout(run, 15 * 60_000);
    const every = setInterval(run, intervalMs);
    first.unref();
    every.unref();
    this.timers.push(first, every);
  }

  stop(): void {
    for (const t of this.timers.splice(0)) clearTimeout(t);
  }
}
