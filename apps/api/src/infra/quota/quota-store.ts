/**
 * Durable fixed-window counters and expiring markers shared by every API instance (mail
 * budgets, invite quotas, reset-request caps, known login networks). Unlike the in-process
 * express-rate-limit stores, they survive restarts, which matters on a free host that sleeps.
 */
export interface QuotaStore {
  /** Increments `key` in the current window and returns the new count. */
  hit(key: string, windowMs: number, now?: number): Promise<number>;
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

  peek(key: string, windowMs: number, now = Date.now()): Promise<number> {
    return Promise.resolve(this.live(windowKey(key, windowMs, now), now)?.count ?? 0);
  }

  mark(key: string, ttlMs: number, now = Date.now()): Promise<void> {
    this.counts.set(`mark:${key}`, { count: 1, expires: now + ttlMs });
    return Promise.resolve();
  }

  has(key: string, now = Date.now()): Promise<boolean> {
    return Promise.resolve(this.live(`mark:${key}`, now) !== undefined);
  }
}
