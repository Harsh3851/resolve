/**
 * Durable fixed-window counters and expiring markers shared by every API instance (mail
 * budgets, invite quotas, reset-request caps, known login networks). Unlike the in-process
 * express-rate-limit stores, they survive restarts, which matters on a free host that sleeps.
 */
export interface QuotaStore {
  /**
   * Atomically takes one unit of `key` in the current window if fewer than `limit` are taken;
   * returns false (and changes nothing) when the window is full. Concurrent callers can never
   * exceed `limit` (re-review RH2).
   */
  reserve(key: string, windowMs: number, limit: number, now?: number): Promise<boolean>;
  /**
   * Atomically adds `n` units to `key` in the current window if the result stays within
   * `limit`; false (nothing changed) otherwise. reserve() for weighted units (AI tokens).
   */
  take(key: string, windowMs: number, n: number, limit: number, now?: number): Promise<boolean>;
  /** Removes up to `n` units from `key` in the current window (never below zero). */
  give(key: string, windowMs: number, n: number, now?: number): Promise<void>;
  /** Gives back a unit taken by reserve() (the guarded action did not happen). */
  refund(key: string, windowMs: number, now?: number): Promise<void>;
  /** Increments `key` in the current window and returns the new count. */
  hit(key: string, windowMs: number, now?: number): Promise<number>;
  /** Adds `n` (> 0) to `key` in the current window and returns the new count (token totals). */
  add(key: string, windowMs: number, n: number, now?: number): Promise<number>;
  /** Count of `key` in the current window, without incrementing. */
  peek(key: string, windowMs: number, now?: number): Promise<number>;
  /** Sets a marker that expires after `ttlMs` (refreshing its expiry if it exists). */
  mark(key: string, ttlMs: number, now?: number): Promise<void>;
  has(key: string, now?: number): Promise<boolean>;
}

export const windowKey = (key: string, windowMs: number, now: number): string =>
  `${key}@${String(Math.floor(now / windowMs))}`;

export const windowEnd = (windowMs: number, now: number): Date =>
  new Date((Math.floor(now / windowMs) + 1) * windowMs);

/** In-memory implementation (unit tests, tooling). Not shared across instances. */
export class MemoryQuotaStore implements QuotaStore {
  private readonly counts = new Map<string, { count: number; expires: number }>();

  private live(k: string, now: number) {
    const e = this.counts.get(k);
    if (e && e.expires <= now) {
      this.counts.delete(k);
      return undefined;
    }
    return e;
  }

  hit(key: string, windowMs: number, now = Date.now()): Promise<number> {
    const k = windowKey(key, windowMs, now);
    const e = this.live(k, now) ?? { count: 0, expires: windowEnd(windowMs, now).getTime() };
    e.count++;
    this.counts.set(k, e);
    return Promise.resolve(e.count);
  }

  add(key: string, windowMs: number, n: number, now = Date.now()): Promise<number> {
    const k = windowKey(key, windowMs, now);
    const e = this.live(k, now) ?? { count: 0, expires: windowEnd(windowMs, now).getTime() };
    e.count += Math.max(0, n);
    this.counts.set(k, e);
    return Promise.resolve(e.count);
  }

  peek(key: string, windowMs: number, now = Date.now()): Promise<number> {
    return Promise.resolve(this.live(windowKey(key, windowMs, now), now)?.count ?? 0);
  }

  reserve(key: string, windowMs: number, limit: number, now = Date.now()): Promise<boolean> {
    const k = windowKey(key, windowMs, now);
    const e = this.live(k, now) ?? { count: 0, expires: windowEnd(windowMs, now).getTime() };
    if (e.count >= limit) return Promise.resolve(false);
    e.count++;
    this.counts.set(k, e);
    return Promise.resolve(true);
  }

  take(
    key: string,
    windowMs: number,
    n: number,
    limit: number,
    now = Date.now(),
  ): Promise<boolean> {
    const k = windowKey(key, windowMs, now);
    const e = this.live(k, now) ?? { count: 0, expires: windowEnd(windowMs, now).getTime() };
    const units = Math.max(0, Math.round(n));
    if (e.count + units > limit) return Promise.resolve(false);
    e.count += units;
    this.counts.set(k, e);
    return Promise.resolve(true);
  }

  give(key: string, windowMs: number, n: number, now = Date.now()): Promise<void> {
    const e = this.live(windowKey(key, windowMs, now), now);
    if (e) e.count = Math.max(0, e.count - Math.max(0, Math.round(n)));
    return Promise.resolve();
  }

  refund(key: string, windowMs: number, now = Date.now()): Promise<void> {
    const e = this.live(windowKey(key, windowMs, now), now);
    if (e && e.count > 0) e.count--;
    return Promise.resolve();
  }

  mark(key: string, ttlMs: number, now = Date.now()): Promise<void> {
    this.counts.set(`mark:${key}`, { count: 1, expires: now + ttlMs });
    return Promise.resolve();
  }

  has(key: string, now = Date.now()): Promise<boolean> {
    return Promise.resolve(this.live(`mark:${key}`, now) !== undefined);
  }
}
