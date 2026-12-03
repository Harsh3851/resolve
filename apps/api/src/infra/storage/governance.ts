import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import {
  dbStatsMeasure,
  PlatformStorageGuard,
  type OpsAlert,
  type PlatformStorageLimits,
} from './platform-guard.js';
import { reconcileStorage } from './reconcile.js';
import {
  registerStorageQuota,
  StorageQuota,
  type StorageProfile,
  type StorageQuotaDeps,
} from './storage-quota.js';

export interface StorageGovernanceOptions {
  limits?: StorageQuotaDeps['limits'];
  platform?: Partial<PlatformStorageLimits>;
  /** Bytes measurement (tests); defaults to dbStats on the connection. */
  measure?: () => Promise<number>;
  /** Reconciliation interval (default 24 h; first run 10 minutes after start). */
  reconcileIntervalMs?: number;
  demoPlan?: string;
}

export interface StorageGovernance {
  quota: StorageQuota;
  guard: PlatformStorageGuard;
  reconcile(): Promise<{ workspaces: number; bytes: number }>;
  start(): void;
  stop(): void;
}

/** Builds and registers storage accounting for `connection` (release security RS-H2). */
export function createStorageGovernance(deps: {
  connection: Connection;
  profile: (workspaceId: string) => Promise<StorageProfile | undefined>;
  logger: Logger;
  alert?: OpsAlert;
  options?: StorageGovernanceOptions;
}): StorageGovernance {
  const o = deps.options ?? {};
  const guard = new PlatformStorageGuard(
    o.measure ?? dbStatsMeasure(deps.connection),
    o.platform,
    deps.logger,
    deps.alert,
  );
  const quota = new StorageQuota({
    connection: deps.connection,
    profile: deps.profile,
    platform: guard,
    logger: deps.logger,
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.demoPlan ? { demoPlan: o.demoPlan } : {}),
  });
  registerStorageQuota(deps.connection, quota);
  const timers: NodeJS.Timeout[] = [];
  const reconcile = () => reconcileStorage(deps.connection, quota, deps.logger);
  const safeReconcile = () => {
    reconcile().catch((err: unknown) => {
      deps.logger.warn({ err }, 'storage reconciliation failed');
    });
  };
  return {
    quota,
    guard,
    reconcile,
    start() {
      guard.start();
      const first = setTimeout(safeReconcile, 10 * 60_000);
      const every = setInterval(safeReconcile, o.reconcileIntervalMs ?? 24 * 3_600_000);
      first.unref();
      every.unref();
      timers.push(first, every);
    },
    stop() {
      guard.stop();
      for (const t of timers.splice(0)) clearTimeout(t);
      registerStorageQuota(deps.connection, null);
    },
  };
}
