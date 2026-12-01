import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { StorageTier } from './storage-quota.js';

/*
 * Platform storage guard (release security RS-H2). Reads the database size (dbStats
 * `dataSize + indexSize`, what the Atlas M0 quota counts) every few minutes and moves between:
 *
 * - `ok`: every tier may write within its own quota;
 * - `admission` (>= admissionRatio, default 80 %): only verified workspaces may store new
 *   content; new workspaces, sign-ups and demos are refused; operators are alerted;
 * - `read_only` (>= readOnlyRatio, default 95 %): no charged write is accepted (503 with
 *   Retry-After), so sessions, jobs and the outbox keep the headroom they need.
 *
 * A failed measurement keeps the last state (and logs); the guard never blocks on its own.
 */

export type PlatformStorageState = 'ok' | 'admission' | 'read_only';

export interface PlatformStorageLimits {
  /** Quota of the database (Atlas M0: 512 MB). */
  platformBytes: number;
  admissionRatio: number;
  readOnlyRatio: number;
  checkIntervalMs: number;
}

export const DEFAULT_PLATFORM_LIMITS: PlatformStorageLimits = {
  platformBytes: 512 * 1024 * 1024,
  admissionRatio: 0.8,
  readOnlyRatio: 0.95,
  checkIntervalMs: 5 * 60_000,
};

export type OpsAlert = (key: string, subject: string, details: Record<string, unknown>) => void;

/** dbStats of the connection's database: bytes counted against the quota. */
export function dbStatsMeasure(connection: Connection): () => Promise<number> {
  return async () => {
    const db = connection.db;
    if (!db) throw new Error('mongo not connected');
    const stats = (await db.command({ dbStats: 1, scale: 1 })) as {
      dataSize?: number;
      indexSize?: number;
    };
    return (stats.dataSize ?? 0) + (stats.indexSize ?? 0);
  };
}

export class PlatformStorageGuard {
  private current: PlatformStorageState = 'ok';
  private used: number | null = null;
  private checkedAt: Date | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly limits: PlatformStorageLimits;

  constructor(
    private readonly measure: () => Promise<number>,
    limits: Partial<PlatformStorageLimits> = {},
    private readonly logger?: Logger,
    private readonly alert?: OpsAlert,
  ) {
    this.limits = { ...DEFAULT_PLATFORM_LIMITS, ...limits };
  }

  get state(): PlatformStorageState {
    return this.current;
  }

  snapshot(): {
    state: PlatformStorageState;
    usedBytes: number | null;
    limitBytes: number;
    checkedAt: string | null;
  } {
    return {
      state: this.current,
      usedBytes: this.used,
      limitBytes: this.limits.platformBytes,
      checkedAt: this.checkedAt?.toISOString() ?? null,
    };
  }

  /** May a workspace of this tier store new content now? */
  admits(tier: StorageTier): boolean {
    if (this.current === 'read_only') return false;
    if (this.current === 'admission') return tier === 'verified';
    return true;
  }

  /** May a new tenant (sign-up, workspace, demo) be created now? */
  admitsNewTenants(): boolean {
    return this.current === 'ok';
  }

  stateFor(usedBytes: number): PlatformStorageState {
    const ratio = usedBytes / this.limits.platformBytes;
    if (ratio >= this.limits.readOnlyRatio) return 'read_only';
    if (ratio >= this.limits.admissionRatio) return 'admission';
    return 'ok';
  }

  async check(): Promise<PlatformStorageState> {
    let used: number;
    try {
      used = await this.measure();
    } catch (err) {
      this.logger?.warn({ err }, 'platform storage measurement failed; keeping the last state');
      return this.current;
    }
    const before = this.current;
    this.used = used;
    this.checkedAt = new Date();
    this.current = this.stateFor(used);
    const details = {
      state: this.current,
      usedMiB: (used / 1024 / 1024).toFixed(1),
      limitMiB: (this.limits.platformBytes / 1024 / 1024).toFixed(0),
      percent: ((used / this.limits.platformBytes) * 100).toFixed(1),
    };
    if (this.current !== before) {
      if (this.current === 'ok') {
        this.logger?.info(details, 'platform storage back to normal');
      } else {
        this.logger?.error(details, 'platform storage restricted');
      }
      this.alert?.(
        `storage:${this.current}`,
        this.current === 'ok'
          ? 'Platform storage back to normal'
          : `Platform storage ${this.current === 'admission' ? 'admission control' : 'READ-ONLY'}`,
        details,
      );
    }
    return this.current;
  }

  start(): void {
    if (this.timer) return;
    void this.check();
    this.timer = setInterval(() => void this.check(), this.limits.checkIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
