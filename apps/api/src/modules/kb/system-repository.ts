import mongoose, { type ClientSession, type Connection } from 'mongoose';
import type { JobQueue, JobSpec } from '../../infra/jobs/queue.js';
import { currentScope, runAsSystem, TenantScopeError } from '../../infra/tenancy/context.js';
import { kbModels } from './repository.js';

/**
 * `jobs` is a system collection (ADR-0009), so enqueueing touches it in an audited system
 * scope. The job's workspace must be the caller's own tenant scope: a KB request can only ever
 * queue work for its own workspace.
 */
export const kbJobsSystemRepository = {
  async enqueue(queue: JobQueue, spec: JobSpec, session?: ClientSession): Promise<void> {
    const scope = currentScope();
    if (scope?.kind !== 'tenant' || scope.workspaceId !== spec.workspaceId) {
      throw new TenantScopeError('KB jobs are enqueued from their own tenant scope only');
    }
    await runAsSystem('enqueue KB ingestion job', () => queue.enqueue(spec, session), {
      ...(scope.requestId ? { requestId: scope.requestId } : {}),
    });
  },
};

/**
 * Platform-wide daily embedding cap (release sweep RS-H2), next to the per-workspace quota:
 * atomically takes `n` units of today's platform allowance, or nothing when it would exceed
 * `limit`. Shared by every instance through one document per UTC day (TTL after 2 days).
 */
/** Atomic conditional increment of one daily counter document (`kb_platform_usage`). */
async function reserveDaily(
  connection: Connection,
  id: string,
  n: number,
  limit: number,
  now: Date,
): Promise<boolean> {
  if (n > limit) return false;
  const m = kbModels(connection).platformUsage;
  try {
    // With upsert, a full day matches nothing and the insert collides on _id (11000).
    await m.findOneAndUpdate(
      // Server-built operator: trusted, or the global sanitizeFilter would wrap it in $eq.
      { _id: id, count: mongoose.trusted({ $lte: limit - n }) },
      {
        $inc: { count: n },
        $setOnInsert: { expiresAt: new Date(now.getTime() + 2 * 86_400_000) },
      },
      { upsert: true, new: true },
    );
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) throw err;
    // 11000: either today's document exists and is full (the filter missed and the upsert's
    // insert collided), or two first reservations of the day raced on the insert (review L1).
    // One plain conditional update tells them apart, as StorageQuota.take does.
    const r = await m.updateOne(
      { _id: id, count: mongoose.trusted({ $lte: limit - n }) },
      { $inc: { count: n } },
    );
    return r.modifiedCount === 1;
  }
}

const dayOf = (now: Date) => now.toISOString().slice(0, 10);

export const kbPlatformSystemRepository = {
  reserveEmbeddings(
    connection: Connection,
    n: number,
    limit: number,
    now = new Date(),
  ): Promise<boolean> {
    return runAsSystem('reserve platform-wide KB embeddings', () =>
      reserveDaily(connection, `embed:${dayOf(now)}`, n, limit, now),
    );
  },

  /**
   * The owner account's daily slice (release fixes): every workspace the account is charged for
   * shares it, so one account cannot spend the platform cap through several workspaces.
   */
  reserveOwnerEmbeddings(
    connection: Connection,
    ownerUserId: string,
    n: number,
    limit: number,
    now = new Date(),
  ): Promise<boolean> {
    return runAsSystem('reserve an owner account slice of KB embeddings', () =>
      reserveDaily(connection, `embed:${dayOf(now)}:owner:${ownerUserId}`, n, limit, now),
    );
  },

  /** Gives back platform units (the job failed before its chunks were stored). */
  refundEmbeddings(connection: Connection, n: number, now = new Date()): Promise<void> {
    return runAsSystem('refund platform-wide KB embeddings', async () => {
      await kbModels(connection).platformUsage.updateOne(
        { _id: `embed:${dayOf(now)}`, count: mongoose.trusted({ $gte: n }) },
        { $inc: { count: -n } },
      );
    });
  },

  /** Gives back an owner's units (the platform cap refused the batch). Never below zero. */
  refundOwnerEmbeddings(
    connection: Connection,
    ownerUserId: string,
    n: number,
    now = new Date(),
  ): Promise<void> {
    return runAsSystem('refund an owner account slice of KB embeddings', async () => {
      await kbModels(connection).platformUsage.updateOne(
        {
          _id: `embed:${dayOf(now)}:owner:${ownerUserId}`,
          count: mongoose.trusted({ $gte: n }),
        },
        { $inc: { count: -n } },
      );
    });
  },

  usage(connection: Connection, now = new Date()): Promise<number> {
    return runAsSystem('read platform-wide KB embedding usage', async () => {
      const doc = await kbModels(connection)
        .platformUsage.findOne({ _id: `embed:${dayOf(now)}` })
        .lean();
      return doc?.count ?? 0;
    });
  },

  /**
   * Deletes every daily slice counter of these accounts (`embed:<day>:owner:<id>`), whatever the
   * day: a deleted account or a purged demo leaves no counter naming it behind. Ids are ULIDs.
   */
  deleteOwnerCounters(connection: Connection, ownerUserIds: readonly string[]): Promise<void> {
    if (ownerUserIds.length === 0) return Promise.resolve();
    for (const id of ownerUserIds) {
      if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw new Error('not an account id');
    }
    const pattern = `^embed:\\d{4}-\\d{2}-\\d{2}:owner:(?:${ownerUserIds.join('|')})$`;
    return runAsSystem('delete owner account slices of KB embeddings', async () => {
      await kbModels(connection)
        .platformUsage.deleteMany({ _id: mongoose.trusted({ $regex: pattern }) })
        .exec();
    });
  },

  ownerUsage(connection: Connection, ownerUserId: string, now = new Date()): Promise<number> {
    return runAsSystem('read an owner account slice of KB embeddings', async () => {
      const doc = await kbModels(connection)
        .platformUsage.findOne({ _id: `embed:${dayOf(now)}:owner:${ownerUserId}` })
        .lean();
      return doc?.count ?? 0;
    });
  },
};
