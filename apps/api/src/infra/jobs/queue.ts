/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions (and the driver WriteConcern) as classes; schema definitions are plain option objects by design */
import { randomUUID } from 'node:crypto';
import { Schema, type ClientSession, type Connection, type Model, type Types } from 'mongoose';
import { systemClock, type Clock } from '../clock.js';
import { markSystemSchema } from '../mongo/tenancy-plugin.js';
import { op } from '../mongo/trusted.js';
import { backoffDelayMs } from '../resilience/backoff.js';
import { runAsSystem } from '../tenancy/context.js';

/*
 * Scope: `jobs` carries a workspaceId path, so the tenancy plugin guards it like a tenant
 * collection. Enqueue/requeue/findByKey run in the job's own tenant scope (filters include the
 * workspaceId) or in system scope; the runner enters an audited system scope for claiming and
 * lease bookkeeping across workspaces.
 *
 * Mongo-backed job queue (ADR-0009), shared by every module (Phase 3 mail/SLA/IMAP/audit relay,
 * Phase 4 KB ingestion). `jobs` is a system collection: claiming must see every workspace's jobs,
 * so tenancy is enforced at execution instead: runner.ts runs a job carrying a workspaceId inside
 * that tenant's scope, where the Mongoose and Kysely guards apply.
 *
 * Contract used by runner.ts: claim -> heartbeat/holdsLease -> complete | fail | release, all
 * fenced on (lockedBy, leaseToken, status=running); reclaimExpired requeues lost leases.
 */

/**
 * `interactive`: people wait on it (mail, AI triage). `bulk`: may wait (ingestion, exports).
 * `notify`: notification fan-out (ADR-0024), short and frequent; it runs in its own runner slot
 * and is never claimed by the other lanes, so a burst of fan-outs cannot delay a reply's mail.
 */
export type PriorityClass = 'interactive' | 'bulk' | 'notify';
export type JobStatus = 'queued' | 'running' | 'done' | 'dead';

export interface JobDoc {
  _id: Types.ObjectId;
  type: string;
  priorityClass: PriorityClass;
  workspaceId: string | null;
  payload: Record<string, unknown>;
  runAt: Date;
  status: JobStatus;
  /** Runs started so far (incremented by claim; 1 during the first run). */
  attempts: number;
  maxAttempts: number;
  lockedBy: string | null;
  leaseToken: string | null;
  lockedUntil: Date | null;
  lastError: string | null;
  idempotencyKey: string | null;
  requestId: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

const schema = markSystemSchema(
  new Schema<JobDoc>(
    {
      type: { type: String, required: true },
      priorityClass: { type: String, enum: ['interactive', 'bulk', 'notify'], required: true },
      workspaceId: { type: String, default: null },
      payload: { type: Schema.Types.Mixed, default: {} },
      runAt: { type: Date, required: true },
      status: { type: String, enum: ['queued', 'running', 'done', 'dead'], required: true },
      attempts: { type: Number, default: 0 },
      maxAttempts: { type: Number, required: true },
      lockedBy: { type: String, default: null },
      leaseToken: { type: String, default: null },
      lockedUntil: { type: Date, default: null },
      lastError: { type: String, default: null },
      idempotencyKey: { type: String, default: null },
      requestId: { type: String, default: null },
      createdAt: { type: Date, required: true },
      updatedAt: { type: Date, required: true },
      finishedAt: { type: Date, default: null },
    },
    { collection: 'jobs', versionKey: false, minimize: false },
  ),
);
schema.index({ status: 1, priorityClass: 1, runAt: 1 }); // claim
schema.index({ status: 1, lockedUntil: 1 }); // reclaim expired leases
schema.index({ workspaceId: 1, priorityClass: 1, status: 1, runAt: 1 }); // per-workspace claim, caps
schema.index(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
schema.index(
  { finishedAt: 1 },
  // Finished jobs are kept one day (Phase 6 review H1: a busy tenant's churn must not pile up).
  { expireAfterSeconds: 86_400, partialFilterExpression: { status: 'done' } },
);

export function jobModel(connection: Connection): Model<JobDoc> {
  return (
    (connection.models['Job'] as Model<JobDoc> | undefined) ??
    connection.model<JobDoc>('Job', schema)
  );
}

export interface JobSpec {
  type: string;
  workspaceId: string | null;
  payload?: Record<string, unknown>;
  runAt?: Date;
  priorityClass?: PriorityClass;
  maxAttempts?: number;
  /** At most one job per key exists; enqueueing an existing key is a no-op. */
  idempotencyKey?: string;
  requestId?: string;
}

/** A failure that must not be retried (bad payload, deleted target): the job goes to `dead`. */
/**
 * Not now: the handler asks to run THIS job again at `runAt`, without counting an attempt and
 * without minting a new job document (busy endpoint, rate limit; Phase 6 review H1).
 */
export class DeferJobError extends Error {
  constructor(readonly runAt: Date) {
    super(`deferred until ${runAt.toISOString()}`);
    this.name = 'DeferJobError';
  }
}

export class PermanentJobError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PermanentJobError';
  }
}

/** This worker no longer owns the job (lease expired and reclaimed); its outcome is discarded. */
export class LeaseLostError extends Error {
  constructor(readonly jobId: string) {
    super(`lease lost for job ${jobId}`);
    this.name = 'LeaseLostError';
  }
}

export interface RetryPolicy {
  baseMs: number;
  capMs: number;
}

export interface JobQueueOptions {
  clock?: Clock;
  random?: () => number;
  /** Lease length; the runner heartbeats every third of it (default 60 s). */
  leaseMs?: number;
  /** Max running jobs per workspace and priority class across the cluster (default 4). */
  workspaceCap?: number;
  defaultMaxAttempts?: number;
  /** Default retry backoff (equal jitter); per-type overrides via `retryPolicies`. */
  retry?: RetryPolicy;
  retryPolicies?: Readonly<Record<string, RetryPolicy>>;
}

const DEFAULT_RETRY: RetryPolicy = { baseMs: 30_000, capMs: 6 * 3_600_000 };

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return raw.slice(0, 500);
}

export class JobQueue {
  readonly model: Model<JobDoc>;
  readonly leaseMs: number;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly workspaceCap: number;
  private readonly defaultMaxAttempts: number;
  private readonly retry: RetryPolicy;
  private readonly retryPolicies: Readonly<Record<string, RetryPolicy>>;
  private readonly listeners = new Set<() => void>();
  /** Last workspace served per class, for round-robin claiming. */
  private readonly lastServed = new Map<string, string>();

  constructor(connection: Connection, opts: JobQueueOptions = {}) {
    this.model = jobModel(connection);
    this.clock = opts.clock ?? systemClock;
    this.random = opts.random ?? Math.random;
    this.leaseMs = opts.leaseMs ?? 60_000;
    this.workspaceCap = opts.workspaceCap ?? 4;
    this.defaultMaxAttempts = opts.defaultMaxAttempts ?? 8;
    this.retry = opts.retry ?? DEFAULT_RETRY;
    this.retryPolicies = opts.retryPolicies ?? {};
  }

  /** Wakes local runners after an enqueue (other instances find the job on their next poll). */
  onEnqueue(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  private newDoc(spec: JobSpec): Omit<JobDoc, '_id'> {
    const now = this.clock.now();
    return {
      type: spec.type,
      priorityClass: spec.priorityClass ?? 'interactive',
      workspaceId: spec.workspaceId,
      payload: spec.payload ?? {},
      runAt: spec.runAt ?? now,
      status: 'queued',
      attempts: 0,
      maxAttempts: spec.maxAttempts ?? this.defaultMaxAttempts,
      lockedBy: null,
      leaseToken: null,
      lockedUntil: null,
      lastError: null,
      idempotencyKey: spec.idempotencyKey ?? null,
      requestId: spec.requestId ?? null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
  }

  /**
   * Adds a job, optionally inside a transaction (outbox: the job exists iff the change commits;
   * pass the session and the runners are woken by the next poll). Keyed jobs are upserted, so a
   * duplicate key is a no-op that never aborts the surrounding transaction.
   */
  async enqueue(spec: JobSpec, session?: ClientSession): Promise<void> {
    const doc = this.newDoc(spec);
    if (doc.idempotencyKey) {
      // workspaceId is in the filter (copied into the inserted document by the upsert), never in
      // the update: inside a tenant scope the guard requires the former and forbids the latter.
      const { workspaceId, ...insert } = doc;
      await this.model.updateOne(
        { idempotencyKey: doc.idempotencyKey, workspaceId },
        { $setOnInsert: insert },
        { upsert: true, ...(session ? { session } : {}) },
      );
    } else {
      await this.model.create([doc], session ? { session } : {});
    }
    if (!session) this.notify();
  }

  /** Enqueues a system job (no workspace) from outside any scope, e.g. a recurring poll at boot. */
  async enqueueSystem(spec: JobSpec & { workspaceId: null }): Promise<void> {
    await runAsSystem(`enqueue ${spec.type}`, () => this.enqueue(spec));
  }

  /** Call after committing a transaction that enqueued jobs, to wake local runners at once. */
  wake(): void {
    this.notify();
  }

  /** Dead-letter replay: a dead (or done) keyed job is queued again with fresh attempts. */
  async requeue(
    idempotencyKey: string,
    workspaceId: string | null,
    session?: ClientSession,
  ): Promise<boolean> {
    const now = this.clock.now();
    const r = await this.model.updateOne(
      { idempotencyKey, workspaceId, status: op({ $in: ['dead', 'done'] }) },
      {
        $set: {
          status: 'queued',
          attempts: 0,
          runAt: now,
          lastError: null,
          finishedAt: null,
          updatedAt: now,
        },
      },
      session ? { session } : {},
    );
    if (r.modifiedCount > 0 && !session) this.notify();
    return r.modifiedCount > 0;
  }

  findByKey(idempotencyKey: string, workspaceId: string | null): Promise<JobDoc | null> {
    return this.model.findOne({ idempotencyKey, workspaceId }).lean<JobDoc>().exec();
  }

  /**
   * Claims the next due job of the given classes: system jobs first (their own lane), then
   * round-robin across workspaces with due work, skipping workspaces already running
   * `workspaceCap` jobs of that class, so one tenant's backlog cannot starve the others (ADR-0009).
   */
  async claim(
    workerId: string,
    classes: readonly PriorityClass[],
    /** Only these job types (the runner's registered handlers), so several runners can share the collection. */
    types?: readonly string[],
  ): Promise<JobDoc | null> {
    if (types?.length === 0) return null;
    for (const cls of classes) {
      const job = await this.claimClass(workerId, cls, types);
      if (job) return job;
    }
    return null;
  }

  private async claimClass(
    workerId: string,
    cls: PriorityClass,
    types: readonly string[] | undefined,
  ): Promise<JobDoc | null> {
    const now = this.clock.now();
    const due = {
      priorityClass: cls,
      status: 'queued',
      runAt: op({ $lte: now }),
      ...(types ? { type: op({ $in: [...types] }) } : {}),
    };
    // Reserved system lane (re-review RH2): platform jobs (IMAP polls, SLA scans, audit relay)
    // carry no workspace and are claimed first, so no tenant backlog can hide them.
    const system = await this.take(workerId, now, { ...due, workspaceId: null });
    if (system) return system;

    // Workspaces already running `workspaceCap` jobs of this class are excluded BEFORE looking for
    // work (RH2: a bounded scan of the oldest jobs found only the saturated tenant). Running jobs
    // are bounded by the worker count, so this aggregation stays small.
    const running = await this.model.aggregate<{ _id: string; n: number }>([
      {
        $match: {
          priorityClass: cls,
          status: 'running',
          lockedUntil: { $gte: now },
          workspaceId: { $ne: null },
        },
      },
      { $group: { _id: '$workspaceId', n: { $sum: 1 } } },
    ]);
    const skip = running.filter((r) => r.n >= this.workspaceCap).map((r) => r._id);

    // Round-robin by workspace id: the next workspace after the last one served that has due
    // work. The {workspaceId, priorityClass, status, runAt} index answers each probe with a seek,
    // so the cost does not grow with any tenant's backlog (review L3).
    let cursor = this.lastServed.get(cls) ?? '';
    let wrapped = cursor === '';
    for (let probes = 0; probes < 64; probes++) {
      const next = await this.model
        .findOne({ ...due, workspaceId: op({ $gt: cursor, $nin: skip }) })
        .sort({ workspaceId: 1 })
        .select({ workspaceId: 1 })
        .lean<{ workspaceId: string }>();
      if (!next) {
        if (wrapped) return null;
        wrapped = true;
        cursor = '';
        continue;
      }
      const job = await this.take(workerId, now, { ...due, workspaceId: next.workspaceId });
      if (job) {
        this.lastServed.set(cls, next.workspaceId);
        return job;
      }
      // Lost a race for that workspace's last due job: move on.
      skip.push(next.workspaceId);
      cursor = next.workspaceId;
    }
    return null;
  }

  private take(workerId: string, now: Date, filter: object): Promise<JobDoc | null> {
    return this.model
      .findOneAndUpdate(
        filter,
        {
          $set: {
            status: 'running',
            lockedBy: workerId,
            leaseToken: randomUUID(),
            lockedUntil: new Date(now.getTime() + this.leaseMs),
            updatedAt: now,
          },
          $inc: { attempts: 1 },
        },
        { sort: { runAt: 1 }, new: true },
      )
      .lean<JobDoc>()
      .exec();
  }

  private fence(job: JobDoc) {
    return {
      _id: job._id,
      lockedBy: job.lockedBy,
      leaseToken: job.leaseToken,
      status: 'running',
    };
  }

  /** Extends the lease; false when this worker no longer holds it. */
  async heartbeat(job: JobDoc): Promise<boolean> {
    const until = new Date(this.clock.now().getTime() + this.leaseMs);
    const r = await this.model.updateOne(this.fence(job), { $set: { lockedUntil: until } });
    return r.matchedCount > 0;
  }

  async holdsLease(job: JobDoc): Promise<boolean> {
    return (await this.model.countDocuments(this.fence(job))) > 0;
  }

  /** Fenced completion; throws LeaseLostError when the lease was lost (outcome discarded). */
  async complete(job: JobDoc): Promise<void> {
    const now = this.clock.now();
    const r = await this.model.updateOne(this.fence(job), {
      $set: {
        status: 'done',
        lockedBy: null,
        leaseToken: null,
        lockedUntil: null,
        finishedAt: now,
        updatedAt: now,
      },
    });
    if (r.matchedCount === 0) throw new LeaseLostError(String(job._id));
  }

  /**
   * Fenced failure: retried with equal-jitter backoff until `maxAttempts`, then `dead` (the dead
   * letter, replayable through `requeue`). PermanentJobError goes straight to `dead`.
   */
  async fail(job: JobDoc, err: unknown): Promise<'queued' | 'dead'> {
    const now = this.clock.now();
    const dead = err instanceof PermanentJobError || job.attempts >= job.maxAttempts;
    const policy = this.retryPolicies[job.type] ?? this.retry;
    const delay = backoffDelayMs(job.attempts, {
      baseMs: policy.baseMs,
      capMs: policy.capMs,
      random: this.random,
    });
    const r = await this.model.updateOne(this.fence(job), {
      $set: {
        status: dead ? 'dead' : 'queued',
        lockedBy: null,
        leaseToken: null,
        lockedUntil: null,
        lastError: errorMessage(err),
        updatedAt: now,
        ...(dead ? { finishedAt: now } : { runAt: new Date(now.getTime() + delay) }),
      },
    });
    if (r.matchedCount === 0) throw new LeaseLostError(String(job._id));
    return dead ? 'dead' : 'queued';
  }

  /** Reschedules the same job at `runAt` without counting the attempt (DeferJobError). */
  async defer(job: JobDoc, runAt: Date): Promise<void> {
    const r = await this.model.updateOne(this.fence(job), {
      $set: {
        status: 'queued',
        lockedBy: null,
        leaseToken: null,
        lockedUntil: null,
        runAt,
        updatedAt: this.clock.now(),
      },
      $inc: { attempts: -1 },
    });
    if (r.matchedCount === 0) throw new LeaseLostError(String(job._id));
  }

  /** Gives a job back without counting the attempt (runner shutdown). */
  async release(job: JobDoc): Promise<void> {
    await this.model.updateOne(this.fence(job), {
      $set: {
        status: 'queued',
        lockedBy: null,
        leaseToken: null,
        lockedUntil: null,
        updatedAt: this.clock.now(),
      },
      $inc: { attempts: -1 },
    });
  }

  /**
   * Requeues running jobs whose lease expired (crashed or partitioned worker). The interrupted
   * run counts as an attempt; a job out of attempts goes to `dead`.
   */
  async reclaimExpired(): Promise<number> {
    const now = this.clock.now();
    const expired = { status: 'running', lockedUntil: op({ $lt: now }) };
    const deadRes = await this.model.updateMany(
      { ...expired, $expr: op({ $gte: ['$attempts', '$maxAttempts'] }) },
      {
        $set: {
          status: 'dead',
          lockedBy: null,
          leaseToken: null,
          lockedUntil: null,
          lastError: 'lease expired on the final attempt',
          finishedAt: now,
          updatedAt: now,
        },
      },
    );
    const requeued = await this.model.updateMany(expired, {
      $set: {
        status: 'queued',
        runAt: now,
        lockedBy: null,
        leaseToken: null,
        lockedUntil: null,
        lastError: 'lease expired',
        updatedAt: now,
      },
    });
    const total = deadRes.modifiedCount + requeued.modifiedCount;
    if (requeued.modifiedCount > 0) this.notify();
    return total;
  }
}
