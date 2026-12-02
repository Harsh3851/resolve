/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions (and the driver WriteConcern) as classes; schema definitions are plain option objects by design */
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import mongoose, { Schema, type ClientSession, type Connection, type Model } from 'mongoose';
import type { SseActor, SseEventType } from '@resolve/shared';
import type { JobQueue, JobSpec } from '../jobs/queue.js';
import { currentScope, TenantScopeError, type WorkspaceId } from '../tenancy/context.js';
import { markSystemSchema } from './tenancy-plugin.js';

/*
 * Transactional outbox (ADR-0008, ADR-0009). A domain change, the realtime events describing it
 * and the jobs it triggers commit in ONE Mongo transaction. Each workspace's event `seq` is
 * allocated inside that transaction from the `counters` document `<ws>:events`, so writes within
 * a workspace serialise on it and commit order equals seq order: replay by seq never skips an
 * event that committed late.
 */

// ------------------------------------------------------------------ counters (system collection)

interface CounterDoc {
  _id: string;
  seq: number;
}

const counterSchema = markSystemSchema(
  new Schema<CounterDoc>(
    { _id: { type: String, required: true }, seq: { type: Number, required: true } },
    { collection: 'counters', versionKey: false },
  ),
);

export function counterModel(connection: Connection): Model<CounterDoc> {
  return (
    (connection.models['Counter'] as Model<CounterDoc> | undefined) ??
    connection.model<CounterDoc>('Counter', counterSchema)
  );
}

function tenantScope(what: string): WorkspaceId {
  const scope = currentScope();
  if (scope?.kind !== 'tenant') throw new TenantScopeError(`${what} needs a tenant scope`);
  return scope.workspaceId;
}

/**
 * Reserves `n` values of the current workspace's counter `name` and returns the first. The key
 * is derived from the tenant scope, so a caller can never touch another workspace's counter.
 */
export async function allocateSequence(
  connection: Connection,
  name: 'events' | 'tickets',
  n: number,
  session?: ClientSession,
): Promise<number> {
  const ws = tenantScope('allocateSequence');
  const doc = await counterModel(connection)
    .findOneAndUpdate(
      { _id: `${ws}:${name}` },
      { $inc: { seq: n } },
      { upsert: true, new: true, ...(session ? { session } : {}) },
    )
    .lean<CounterDoc>();
  return doc.seq - n + 1;
}

/** Current value of the workspace's counter (0 when nothing was allocated yet). */
export async function currentSequence(
  connection: Connection,
  name: 'events' | 'tickets',
): Promise<number> {
  const ws = tenantScope('currentSequence');
  const doc = await counterModel(connection).findById(`${ws}:${name}`).lean<CounterDoc>();
  return doc?.seq ?? 0;
}

// ------------------------------------------------------------------ events (tenant collection)

export interface EventDoc {
  _id: mongoose.Types.ObjectId;
  workspaceId: string;
  seq: number;
  type: SseEventType;
  data: unknown;
  actor: SseActor;
  createdAt: Date;
}

/** Replay window (ADR-0008): 24 h, enforced by the TTL index. */
export const EVENT_RETENTION_SECONDS = 86_400;

const eventSchema = new Schema<EventDoc>(
  {
    workspaceId: { type: String, required: true },
    seq: { type: Number, required: true },
    type: { type: String, required: true },
    data: { type: Schema.Types.Mixed, required: true },
    actor: {
      type: { type: String, required: true },
      id: { type: String, default: null },
    },
    createdAt: { type: Date, required: true },
  },
  { collection: 'events', versionKey: false, minimize: false },
);
eventSchema.index({ workspaceId: 1, seq: 1 }, { unique: true });
// TTL indexes must be single-field; it is never used to answer queries, so it cannot widen one.
eventSchema.index({ createdAt: 1 }, { expireAfterSeconds: EVENT_RETENTION_SECONDS });

export function eventModel(connection: Connection): Model<EventDoc> {
  return (
    (connection.models['Event'] as Model<EventDoc> | undefined) ??
    connection.model<EventDoc>('Event', eventSchema)
  );
}

export const EVENTS_COLLECTION = 'events';

// ------------------------------------------------------------------ transactions

/**
 * Upper bound of one event's serialised data (review H3): events carry ids and small summaries,
 * so replaying the 24 h window never means loading message bodies. A bigger payload is a bug.
 */
export const MAX_EVENT_BYTES = 16 * 1024;

function checkEventSize(type: string, data: unknown): void {
  const json = JSON.stringify(data) as string | undefined;
  const bytes = Buffer.byteLength(json ?? '');
  if (bytes > MAX_EVENT_BYTES) {
    throw new Error(`event ${type} is ${String(bytes)} bytes (max ${String(MAX_EVENT_BYTES)})`);
  }
}

// ------------------------------------------------------------------ webhook fan-out (Phase 6)

/** Job that turns committed events into webhook deliveries (modules/webhooks). */
export const WEBHOOK_FANOUT_JOB = 'webhook.fanout';

/** Event types that can produce a webhook (modules/webhooks/events.ts maps them). */
export const WEBHOOK_SOURCE_TYPES: ReadonlySet<SseEventType> = new Set<SseEventType>([
  'ticket.created',
  'ticket.updated',
  'ticket.deleted',
  'ticket.restored',
  'message.created',
  'sla.breached',
  'ai.draft.changed',
  'csat.received',
]);

/**
 * Marks whether the current workspace has (or may have) enabled webhook endpoints. Read inside
 * every outbox transaction, so a workspace without endpoints never pays for fan-out jobs.
 */
export async function setWebhookFlag(connection: Connection, enabled: boolean): Promise<void> {
  const ws = tenantScope('setWebhookFlag');
  await counterModel(connection).updateOne(
    { _id: `${ws}:webhooks` },
    { $set: { seq: enabled ? 1 : 0 } },
    { upsert: true },
  );
}

/** In the transaction's session: enqueues one fan-out job for the events, if any can matter. */
async function enqueueWebhookFanout(
  connection: Connection,
  jobs: JobQueue,
  workspaceId: string,
  events: readonly EventDoc[],
  session: ClientSession,
): Promise<boolean> {
  const relevant = events.filter((e) => WEBHOOK_SOURCE_TYPES.has(e.type));
  const first = relevant[0];
  const last = relevant.at(-1);
  if (!first || !last) return false;
  const flag = await counterModel(connection)
    .findById(`${workspaceId}:webhooks`)
    .session(session)
    .lean<CounterDoc>();
  if (!flag || flag.seq <= 0) return false;
  await jobs.enqueue(
    {
      type: WEBHOOK_FANOUT_JOB,
      workspaceId,
      payload: { fromSeq: first.seq, toSeq: last.seq },
      priorityClass: 'bulk',
      maxAttempts: 10,
      idempotencyKey: `wh:fan:${workspaceId}:${String(first.seq)}`,
    },
    session,
  );
  return true;
}

/**
 * Jobs other modules derive from committed events (CSAT survey on resolve, Phase 6), enqueued in
 * the same transaction. Hooks are pure and keyed jobs make them idempotent.
 */
export type OutboxJobHook = (workspaceId: string, events: readonly EventDoc[]) => JobSpec[];
const jobHooks = new Map<string, OutboxJobHook>();

export function registerOutboxJobHook(name: string, hook: OutboxJobHook): void {
  jobHooks.set(name, hook);
}

export interface PendingEvent {
  type: SseEventType;
  data: unknown;
  actor: SseActor;
}

export interface OutboxTx {
  readonly session: ClientSession;
  /** Records a realtime event; seq is allocated at commit time. */
  emit(type: SseEventType, data: unknown, actor: SseActor): void;
  /** Enqueues a job that exists only if the transaction commits. */
  enqueue(job: JobSpec): void;
}

export interface OutboxResult<T> {
  result: T;
  events: EventDoc[];
}

export class TransactionConflictError extends Error {
  constructor(cause: unknown) {
    super('transaction kept conflicting; retry later', { cause });
    this.name = 'TransactionConflictError';
  }
}

interface LabelledError {
  hasErrorLabel?: (label: string) => boolean;
  errorLabels?: string[];
}

function hasLabel(err: unknown, label: string): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as LabelledError;
  if (typeof e.hasErrorLabel === 'function') return e.hasErrorLabel(label);
  return Array.isArray(e.errorLabels) && e.errorLabels.includes(label);
}

export interface OutboxOptions {
  /** Attempts for TransientTransactionError (write conflicts), with jitter. Default 5. */
  maxAttempts?: number;
  now?: () => Date;
  random?: () => number;
}

/**
 * Runs `fn` in a Mongo transaction in the current tenant scope, then appends its events (one
 * contiguous seq block, allocated last so the counter is held as briefly as possible) and its
 * jobs before committing. Write conflicts are retried a bounded number of times with jitter;
 * `fn` must therefore be safe to re-run (do all writes through `tx.session`).
 */
export async function runOutboxTransaction<T>(
  connection: Connection,
  jobs: JobQueue,
  fn: (tx: OutboxTx) => Promise<T>,
  opts: OutboxOptions = {},
): Promise<OutboxResult<T>> {
  const workspaceId = tenantScope('runOutboxTransaction');
  // A nested outbox transaction for the same workspace would wait for itself forever (L2).
  if (inOutbox.getStore() === workspaceId) {
    throw new Error('nested runOutboxTransaction for the same workspace');
  }
  return serialised(workspaceId, () =>
    inOutbox.run(workspaceId, () => runTransaction(connection, jobs, workspaceId, fn, opts)),
  );
}

const inOutbox = new AsyncLocalStorage<string>();
/** Transactions queued per workspace and process before callers get "busy" (L2). */
export const MAX_QUEUED_TRANSACTIONS = 200;
const queued = new Map<string, number>();

/*
 * Every transaction of a workspace increments the same `<ws>:events` counter, so concurrent ones
 * conflict and all but one abort. Queuing them per workspace in this process removes local
 * conflicts entirely (they would serialise on the counter anyway); conflicts between instances
 * remain and get the bounded retries below.
 */
const tails = new Map<string, Promise<unknown>>();

function serialised<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const depth = queued.get(key) ?? 0;
  if (depth >= MAX_QUEUED_TRANSACTIONS) {
    return Promise.reject(new TransactionConflictError(new Error('workspace write queue is full')));
  }
  queued.set(key, depth + 1);
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run
    .catch(() => undefined)
    .finally(() => {
      const left = (queued.get(key) ?? 1) - 1;
      if (left <= 0) queued.delete(key);
      else queued.set(key, left);
    });
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

async function runTransaction<T>(
  connection: Connection,
  jobs: JobQueue,
  workspaceId: WorkspaceId,
  fn: (tx: OutboxTx) => Promise<T>,
  opts: OutboxOptions,
): Promise<OutboxResult<T>> {
  const maxAttempts = opts.maxAttempts ?? 5;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? (() => new Date());
  const session = await connection.startSession();
  try {
    for (let attempt = 1; ; attempt++) {
      const pending: PendingEvent[] = [];
      const pendingJobs: JobSpec[] = [];
      const tx: OutboxTx = {
        session,
        emit: (type, data, actor) => {
          checkEventSize(type, data);
          pending.push({ type, data, actor });
        },
        enqueue: (job) => pendingJobs.push(job),
      };
      session.startTransaction({
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        // A hung commit must not hold the workspace's write queue indefinitely (L2).
        maxCommitTimeMS: 10_000,
      });
      try {
        const result = await fn(tx);
        let events: EventDoc[] = [];
        if (pending.length > 0) {
          const first = await allocateSequence(connection, 'events', pending.length, session);
          const createdAt = now();
          const docs = pending.map((e, i) => ({
            _id: new mongoose.Types.ObjectId(),
            workspaceId,
            seq: first + i,
            type: e.type,
            data: e.data,
            actor: e.actor,
            createdAt,
          }));
          await eventModel(connection).insertMany(docs, { session });
          events = docs;
        }
        for (const job of pendingJobs) await jobs.enqueue(job, session);
        let derived = await enqueueWebhookFanout(connection, jobs, workspaceId, events, session);
        for (const hook of jobHooks.values()) {
          for (const job of hook(workspaceId, events)) {
            await jobs.enqueue(job, session);
            derived = true;
          }
        }
        await commitWithRetry(session);
        if (pendingJobs.length > 0 || derived) jobs.wake();
        return { result, events };
      } catch (err) {
        if (session.inTransaction()) await session.abortTransaction().catch(() => undefined);
        if (!hasLabel(err, 'TransientTransactionError')) throw err;
        if (attempt >= maxAttempts) throw new TransactionConflictError(err);
        await sleep(Math.round(Math.min(200, 5 * 2 ** attempt) * (0.5 + random())));
      }
    }
  } finally {
    await session.endSession();
  }
}

/**
 * Appends events inside a transaction the CALLER owns (another module's own outbox-style write,
 * e.g. the KB): seq is allocated from `<ws>:events` in that session, so the events commit or roll
 * back with the caller's change. Tenant scope required.
 */
export async function appendEventsInSession(
  connection: Connection,
  session: ClientSession,
  events: readonly PendingEvent[],
  now: Date,
): Promise<EventDoc[]> {
  const workspaceId = tenantScope('appendEventsInSession');
  if (events.length === 0) return [];
  for (const e of events) checkEventSize(e.type, e.data);
  const first = await allocateSequence(connection, 'events', events.length, session);
  const docs = events.map((e, i) => ({
    _id: new mongoose.Types.ObjectId(),
    workspaceId,
    seq: first + i,
    type: e.type,
    data: e.data,
    actor: e.actor,
    createdAt: now,
  }));
  await eventModel(connection).insertMany(docs, { session });
  return docs;
}

async function commitWithRetry(session: ClientSession): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await session.commitTransaction();
      return;
    } catch (err) {
      if (hasLabel(err, 'UnknownTransactionCommitResult') && attempt < 3) continue;
      throw err;
    }
  }
}
