/** Raised when bounded work cannot start soon enough; mapped to 503 + Retry-After. */
export class CapacityError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds = 5,
  ) {
    super(message);
    this.name = 'CapacityError';
  }
}

export interface SemaphoreOptions {
  /** Waiters allowed beyond the running slots; further callers fail fast. */
  maxQueue?: number;
  /** Longest a waiter may queue before failing. */
  maxWaitMs?: number;
}

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Counting semaphore bounding concurrent expensive work (argon2: memory per hash). The queue
 * is bounded and waits have a deadline, so a flood cannot pile up unbounded latency for every
 * tenant (Phase 2 review M5): excess callers get a CapacityError at once.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];
  private readonly maxQueue: number;
  private readonly maxWaitMs: number;

  constructor(
    private readonly limit: number,
    opts: SemaphoreOptions = {},
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('semaphore limit must be >= 1');
    this.maxQueue = opts.maxQueue ?? Number.POSITIVE_INFINITY;
    this.maxWaitMs = opts.maxWaitMs ?? Number.POSITIVE_INFINITY;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      if (this.waiters.length >= this.maxQueue) throw new CapacityError('work queue is full');
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          timer: setTimeout(
            () => {
              const i = this.waiters.indexOf(waiter);
              if (i >= 0) this.waiters.splice(i, 1);
              reject(new CapacityError('timed out waiting for capacity'));
            },
            Math.min(this.maxWaitMs, 2_147_483_647),
          ),
        };
        waiter.timer.unref();
        this.waiters.push(waiter);
      });
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(); // the slot passes to the next waiter
      } else {
        this.active--;
      }
    }
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }
}
