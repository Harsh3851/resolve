import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import type { Logger } from 'pino';
import { runAsSystem, runInTenant, toWorkspaceId } from '../tenancy/context.js';
import {
  DeferJobError,
  LeaseLostError,
  PermanentJobError,
  type JobDoc,
  type JobQueue,
  type PriorityClass,
} from './queue.js';

/** Queue bookkeeping reads every workspace's jobs: audited system scope (ADR-0007). */
/** Claims, heartbeats and lease bookkeeping: routine, so audited at debug (main.ts auditor). */
const asSystem = <T>(fn: () => Promise<T>): Promise<T> =>
  runAsSystem('job runner', fn, { routine: true });

export interface JobContext {
  readonly id: string;
  readonly type: string;
  readonly workspaceId: string | null;
  readonly payload: Record<string, unknown>;
  /** 1 on the first run. */
  readonly attempt: number;
  readonly maxAttempts: number;
  /** True when this run is the last one before the job goes to `dead`. */
  readonly finalAttempt: boolean;
  /** Aborted when the lease is lost or the runner stops. */
  readonly signal: AbortSignal;
  /**
   * Throws LeaseLostError unless this worker still owns the job. With `session`, the check is a
   * fenced write to the job document inside the caller's transaction: a concurrent reclaim
   * conflicts with it, so the caller's commit and the lease are atomic (review M2).
   */
  assertLease(session?: ClientSession): Promise<void>;
}

export type JobHandler = (job: JobContext) => Promise<void>;

export interface RunnerOptions {
  /** Concurrent jobs in this process (default 2 on the 512 MB instance). */
  concurrency?: number;
  /** Slots only interactive jobs may use, so bulk work never starves triage (default 1). */
  interactiveReserve?: number;
  /**
   * Extra slots for the `notify` lane (notification fan-out, default 1). They come on top of
   * `concurrency` and run nothing else, so fan-outs never wait behind bulk work and never take a
   * slot an interactive job (a reply's mail) could use.
   */
  notifyConcurrency?: number;
  /**
   * Poll interval while there is work (default 500 ms). Enqueues in this process and finished
   * jobs wake the runner at once, so this only bounds the latency of delayed jobs (retries,
   * runAt) and of jobs enqueued by another process.
   */
  pollMs?: number;
  /**
   * Idle backoff ceiling (default 16 x pollMs, so 8 s in production): every poll that finds
   * nothing doubles the interval up to this, and a claimed job or a wake-up resets it. An idle
   * instance then queries Mongo about once every 8 s instead of twice a second (Render and
   * Atlas free-tier bandwidth). A separate ROLE=worker uses a lower ceiling
   * (maxIdlePollMsForRole).
   */
  maxIdlePollMs?: number;
  /** How often expired leases are reclaimed (default 15 s). */
  reclaimMs?: number;
}

/** Idle backoff ceiling of a separate worker process (ROLE=worker). */
export const WORKER_MAX_IDLE_POLL_MS = 2_000;

/**
 * Idle backoff ceiling for a process role, or undefined for the default. ROLE=all is woken at
 * once by its own enqueues, so its 8 s default only delays retries and scheduled jobs. A separate
 * ROLE=worker is never woken by the HTTP process's enqueues: its ceiling is how long a new
 * interactive job (a reply, AI triage) can wait to be picked up, so it is 2 s there (an idle
 * worker then costs a quarter of the 500 ms polling rate). ROLE=http runs no jobs.
 */
export function maxIdlePollMsForRole(role: 'all' | 'http' | 'worker'): number | undefined {
  return role === 'worker' ? WORKER_MAX_IDLE_POLL_MS : undefined;
}

/**
 * Claims and runs jobs (ADR-0009). Handlers run in the job's tenant scope (system jobs, with no
 * workspace, in an audited system scope), with a heartbeat that extends the lease; a lost lease
 * aborts the handler's signal and its outcome is discarded.
 */
export class JobRunner {
  readonly workerId = `w-${randomUUID()}`;
  private readonly handlers = new Map<string, JobHandler>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly running: Record<PriorityClass, number> = { interactive: 0, bulk: 0, notify: 0 };
  private readonly concurrency: number;
  private readonly notifyConcurrency: number;
  private readonly reserve: number;
  private readonly pollMs: number;
  private readonly maxIdlePollMs: number;
  /** Current poll delay: pollMs after work, doubling while idle up to maxIdlePollMs. */
  private nextPollMs: number;
  private readonly reclaimMs: number;
  private stopped = true;
  private timer: NodeJS.Timeout | undefined;
  private reclaimTimer: NodeJS.Timeout | undefined;
  private pumping = false;
  private pumpAgain = false;
  private readonly controller = new AbortController();
  private unsubscribe: (() => void) | undefined;
  private readonly detachedPump: () => void;

  constructor(
    private readonly queue: JobQueue,
    private readonly logger: Logger,
    opts: RunnerOptions = {},
  ) {
    this.concurrency = Math.max(1, opts.concurrency ?? 2);
    this.reserve = Math.min(this.concurrency - 1, Math.max(0, opts.interactiveReserve ?? 1));
    this.notifyConcurrency = Math.max(0, opts.notifyConcurrency ?? 1);
    this.pollMs = opts.pollMs ?? 500;
    this.maxIdlePollMs = Math.max(this.pollMs, opts.maxIdlePollMs ?? this.pollMs * 16);
    this.nextPollMs = this.pollMs;
    this.reclaimMs = opts.reclaimMs ?? 15_000;
    // Enqueues wake the runner from inside a request's tenant scope; the pump must not inherit
    // that scope (AsyncLocalStorage follows the call), or a job of another workspace would be
    // started inside it and refused. Bound once here, at composition time, outside any scope.
    this.detachedPump = AsyncResource.bind(() => {
      void this.pump();
    });
  }

  register(type: string, handler: JobHandler): void {
    if (this.handlers.has(type)) throw new Error(`job handler ${type} registered twice`);
    this.handlers.set(type, handler);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribe = this.queue.onEnqueue(() => {
      this.kick();
    });
    this.reclaimTimer = setInterval(() => {
      asSystem(() => this.queue.reclaimExpired()).catch((err: unknown) => {
        this.logger.warn({ err }, 'job lease reclaim failed');
      });
    }, this.reclaimMs);
    this.reclaimTimer.unref();
    this.kick();
  }

  /** Stops claiming, aborts running handlers and waits for them (their leases then expire). */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    if (this.timer) clearTimeout(this.timer);
    if (this.reclaimTimer) clearInterval(this.reclaimTimer);
    this.controller.abort();
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** Resolves once no job is running in this process (tests). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** Current idle poll delay (tests). */
  get pollDelayMs(): number {
    return this.nextPollMs;
  }

  private kick(): void {
    if (this.stopped) return;
    // Something happened (enqueue, finished job): poll at the fast rate again.
    this.nextPollMs = this.pollMs;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.detachedPump();
  }

  private schedule(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pump();
    }, this.nextPollMs);
    this.timer.unref();
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    let claimed = false;
    try {
      do {
        this.pumpAgain = false;
        while (!this.stopped) {
          const classes = this.claimableClasses();
          if (classes.length === 0) break;
          const job = await asSystem(() =>
            this.queue.claim(this.workerId, classes, [...this.handlers.keys()]),
          );
          if (!job) break;
          claimed = true;
          this.launch(job);
        }
      } while (this.shouldPumpAgain());
    } catch (err) {
      this.logger.warn({ err }, 'job claim failed');
    } finally {
      this.pumping = false;
      // Found work: keep polling fast. Found nothing (or the claim failed): back off.
      this.nextPollMs = claimed ? this.pollMs : Math.min(this.maxIdlePollMs, this.nextPollMs * 2);
      this.schedule();
    }
  }

  /**
   * Classes a free slot may take, in claim order. Interactive and bulk share `concurrency` (bulk
   * never takes the reserved slots); `notify` has its own slots, never used by the others, and
   * is tried before bulk so a long bulk backlog does not hold notifications back.
   */
  private claimableClasses(): PriorityClass[] {
    const regularFree = this.running.interactive + this.running.bulk < this.concurrency;
    const bulkAllowed = regularFree && this.running.bulk < this.concurrency - this.reserve;
    const notifyFree = this.running.notify < this.notifyConcurrency;
    const classes: PriorityClass[] = [];
    if (regularFree) classes.push('interactive');
    if (notifyFree) classes.push('notify');
    if (bulkAllowed) classes.push('bulk');
    return classes;
  }

  /** Read through a method: `pump()` resets the flag, so narrowing would assume it stays false. */
  private shouldPumpAgain(): boolean {
    return this.pumpAgain && !this.stopped;
  }

  private launch(job: JobDoc): void {
    this.running[job.priorityClass]++;
    const task = this.execute(job).finally(() => {
      this.running[job.priorityClass]--;
      this.inFlight.delete(task);
      this.kick();
    });
    this.inFlight.add(task);
  }

  private async execute(job: JobDoc): Promise<void> {
    const id = String(job._id);
    const log = this.logger.child({
      jobId: id,
      jobType: job.type,
      workspaceId: job.workspaceId ?? undefined,
      reqId: job.requestId ?? undefined,
      attempt: job.attempts,
    });
    const lease = new AbortController();
    const onStop = () => {
      lease.abort(new Error('runner stopping'));
    };
    this.controller.signal.addEventListener('abort', onStop);
    const beat = setInterval(
      () => {
        asSystem(() => this.queue.heartbeat(job))
          .then((held) => {
            if (!held) lease.abort(new LeaseLostError(id));
          })
          .catch((err: unknown) => {
            log.warn({ err }, 'job heartbeat failed');
          });
      },
      Math.max(1_000, Math.floor(this.queue.leaseMs / 3)),
    );
    beat.unref();
    const ctx: JobContext = {
      id,
      type: job.type,
      workspaceId: job.workspaceId,
      payload: job.payload,
      attempt: job.attempts,
      maxAttempts: job.maxAttempts,
      finalAttempt: job.attempts >= job.maxAttempts,
      signal: lease.signal,
      assertLease: async (session?: ClientSession) => {
        if (lease.signal.aborted) throw new LeaseLostError(id);
        if (!session) {
          if (!(await asSystem(() => this.queue.holdsLease(job)))) throw new LeaseLostError(id);
          return;
        }
        const res = await asSystem(() =>
          this.queue.model.updateOne(
            { _id: job._id, lockedBy: job.lockedBy, leaseToken: job.leaseToken, status: 'running' },
            { $set: { updatedAt: new Date() } },
            { session },
          ),
        );
        if (res.matchedCount !== 1) throw new LeaseLostError(id);
      },
    };
    try {
      const handler = this.handlers.get(job.type);
      if (!handler) throw new PermanentJobError(`no handler for job type ${job.type}`);
      const run = () => handler(ctx);
      if (job.workspaceId === null) {
        await runAsSystem(`job ${job.type}`, run);
      } else {
        await runInTenant(
          {
            workspaceId: toWorkspaceId(job.workspaceId),
            ...(job.requestId ? { requestId: job.requestId } : {}),
          },
          run,
        );
      }
      await asSystem(() => this.queue.complete(job));
      log.debug('job done');
    } catch (err) {
      if (err instanceof LeaseLostError || lease.signal.reason instanceof LeaseLostError) {
        log.warn('job lease lost; outcome discarded');
        return;
      }
      if (this.stopped && lease.signal.aborted) {
        await asSystem(() => this.queue.release(job)).catch((releaseErr: unknown) => {
          log.warn({ err: releaseErr }, 'job release on shutdown failed');
        });
        return;
      }
      if (err instanceof DeferJobError) {
        await asSystem(() => this.queue.defer(job, err.runAt)).catch((deferErr: unknown) => {
          log.warn({ err: deferErr }, 'job deferral failed');
        });
        return;
      }
      try {
        const status = await asSystem(() => this.queue.fail(job, err));
        log[status === 'dead' ? 'error' : 'warn']({ err, status }, 'job failed');
      } catch (failErr) {
        if (failErr instanceof LeaseLostError) log.warn('job lease lost while failing');
        else log.error({ err: failErr }, 'job failure could not be recorded');
      }
    } finally {
      clearInterval(beat);
      this.controller.signal.removeEventListener('abort', onStop);
    }
  }
}
