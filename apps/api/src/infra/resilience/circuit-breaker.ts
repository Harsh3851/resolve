export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the circuit (default 5). */
  consecutiveFailures?: number;
  /** Size of the sliding outcome window (default 20). */
  window?: number;
  /** Failure ratio over a full window that opens the circuit (default 0.5, i.e. > 50 %). */
  failureRatio?: number;
  /** How long the circuit stays open before one probe is allowed (default 30 s). */
  openMs?: number;
  now?: () => number;
}

export class CircuitOpenError extends Error {
  constructor(
    readonly breaker: string,
    readonly retryAt: number,
  ) {
    super(`${breaker} circuit is open`);
    this.name = 'CircuitOpenError';
  }
}

/**
 * Per-dependency circuit breaker (ADR-0010): opens after N consecutive failures or when more
 * than half of the last 20 calls failed; after `openMs` (or the dependency's Retry-After) a
 * single half-open probe decides whether it closes again.
 */
export class CircuitBreaker {
  private state_: CircuitState = 'closed';
  private consecutive = 0;
  private readonly outcomes: boolean[] = [];
  private openUntil = 0;
  private probing = false;
  private readonly opts: Required<Omit<CircuitBreakerOptions, 'now'>>;
  private readonly now: () => number;

  constructor(
    readonly name: string,
    options: CircuitBreakerOptions = {},
  ) {
    this.opts = {
      consecutiveFailures: options.consecutiveFailures ?? 5,
      window: options.window ?? 20,
      failureRatio: options.failureRatio ?? 0.5,
      openMs: options.openMs ?? 30_000,
    };
    this.now = options.now ?? Date.now;
  }

  get state(): CircuitState {
    if (this.state_ === 'open' && this.now() >= this.openUntil) return 'half-open';
    return this.state_;
  }

  /** Runs `fn` through the breaker; throws CircuitOpenError without calling it while open. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.state;
    if (state === 'open' || (state === 'half-open' && this.probing)) {
      throw new CircuitOpenError(this.name, this.openUntil);
    }
    if (state === 'half-open') this.probing = true;
    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure(retryAfterMs(err));
      throw err;
    } finally {
      if (state === 'half-open') this.probing = false;
    }
  }

  private record(ok: boolean): void {
    this.outcomes.push(ok);
    if (this.outcomes.length > this.opts.window) this.outcomes.shift();
  }

  private onSuccess(): void {
    this.record(true);
    this.consecutive = 0;
    if (this.state_ === 'open') {
      this.state_ = 'closed';
      this.outcomes.length = 0;
    }
  }

  private onFailure(retryAfter: number | undefined): void {
    this.record(false);
    this.consecutive++;
    const failures = this.outcomes.filter((o) => !o).length;
    const ratioTripped =
      this.outcomes.length >= this.opts.window &&
      failures / this.outcomes.length > this.opts.failureRatio;
    if (
      this.state_ === 'open' ||
      this.consecutive >= this.opts.consecutiveFailures ||
      ratioTripped ||
      retryAfter !== undefined
    ) {
      this.state_ = 'open';
      this.openUntil = this.now() + Math.max(this.opts.openMs, retryAfter ?? 0);
    }
  }
}

/** Errors may carry a dependency's Retry-After (ms); a 429 with one opens the circuit at once. */
function retryAfterMs(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const v = (err as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}
