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
export const kbPlatformSystemRepository = {
  reserveEmbeddings(
    connection: Connection,
    n: number,
    limit: number,
    now = new Date(),
  ): Promise<boolean> {
    if (n > limit) return Promise.resolve(false);
    const day = now.toISOString().slice(0, 10);
    const m = kbModels(connection).platformUsage;
    return runAsSystem('reserve platform-wide KB embeddings', async () => {
      try {
        // With upsert, a full day matches nothing and the insert collides on _id (11000).
        await m.findOneAndUpdate(
          // Server-built operator: trusted, or the global sanitizeFilter would wrap it in $eq.
          { _id: `embed:${day}`, count: mongoose.trusted({ $lte: limit - n }) },
          {
            $inc: { count: n },
            $setOnInsert: { expiresAt: new Date(now.getTime() + 2 * 86_400_000) },
          },
          { upsert: true, new: true },
        );
        return true;
      } catch (err) {
        // 11000: today's document exists and the condition failed (the upsert collided): full.
        if ((err as { code?: unknown }).code === 11000) return false;
        throw err;
      }
    });
  },

  usage(connection: Connection, now = new Date()): Promise<number> {
    const day = now.toISOString().slice(0, 10);
    return runAsSystem('read platform-wide KB embedding usage', async () => {
      const doc = await kbModels(connection)
        .platformUsage.findOne({ _id: `embed:${day}` })
        .lean();
      return doc?.count ?? 0;
    });
  },
};
