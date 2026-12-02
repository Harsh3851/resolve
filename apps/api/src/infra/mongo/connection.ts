import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { ReadinessCheck } from '../readiness.js';
import { storageAccountingPlugin } from '../storage/storage-quota.js';
import { tenancyPlugin } from './tenancy-plugin.js';

// Unknown filter keys and unknown document fields THROW instead of being silently stripped:
// a typo'd key (`workspaceID`, `stauts`) would otherwise widen a query, update or delete.
mongoose.set('strictQuery', 'throw');
mongoose.set('strict', 'throw');
// Wrap `$`-operators found in user-supplied filter values in $eq (NoSQL operator injection).
mongoose.set('sanitizeFilter', true);
// Tenancy guard on every top-level schema (ADR-0007). Sub-document schemas are not models.
mongoose.set('applyPluginsToChildSchemas', false);
mongoose.plugin(tenancyPlugin);
// Storage accounting on charged collections (release security RS-H2); a no-op until a
// StorageQuota is registered for the connection.
mongoose.plugin(storageAccountingPlugin);

export interface MongoOptions {
  uri: string;
  /** Build indexes from schemas on startup. Off in production, where indexes are synced explicitly. */
  autoIndex: boolean;
  logger: Logger;
  maxBackoffMs?: number;
  serverSelectionTimeoutMs?: number;
  /**
   * Give up connecting after this long (startup deadline, like MySQL's 60 s in main.ts):
   * connect() then rejects with MongoStartupError so the boot fails loudly (log + alert) and the
   * platform restarts the instance, instead of retrying forever without listening. Unset: retry
   * until connected or closed.
   */
  connectDeadlineMs?: number;
}

/** Mongo did not connect before the startup deadline. */
export class MongoStartupError extends Error {
  constructor(deadlineMs: number, attempts: number, cause: unknown) {
    const reason = cause instanceof Error ? cause.name : 'unknown error';
    super(
      `mongo did not connect within ${String(deadlineMs)} ms (${String(attempts)} attempts, last error: ${reason}); check MONGO_URI, Atlas network access and status`,
      { cause },
    );
    this.name = 'MongoStartupError';
  }
}

export interface MongoHandle {
  readonly connection: Connection;
  /**
   * Connects, retrying with capped exponential backoff until connected, closed, or past
   * `connectDeadlineMs` (then rejects with MongoStartupError).
   */
  connect(): Promise<void>;
  close(): Promise<void>;
}

export function createMongo(opts: MongoOptions): MongoHandle {
  const connection = mongoose.createConnection();
  const maxBackoff = opts.maxBackoffMs ?? 30_000;
  let closed = false;
  // A function (not the variable) so control-flow narrowing does not assume `closed`
  // is unchanged across awaits: close() flips it concurrently.
  const isClosed = () => closed;
  let wake: (() => void) | undefined;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });

  return {
    connection,
    async connect() {
      const started = Date.now();
      for (let attempt = 1; !isClosed(); attempt++) {
        try {
          await connection.openUri(opts.uri, {
            autoIndex: opts.autoIndex,
            serverSelectionTimeoutMS: opts.serverSelectionTimeoutMs ?? 5_000,
            // Fail fast while disconnected instead of buffering operations for 10 s.
            bufferCommands: false,
            maxPoolSize: 20,
          });
          opts.logger.info({ attempt }, 'mongo connected');
          return;
        } catch (err) {
          if (isClosed()) return;
          const delay = Math.min(maxBackoff, 500 * 2 ** (attempt - 1));
          const deadline = opts.connectDeadlineMs;
          if (deadline !== undefined && Date.now() - started + delay > deadline) {
            // Stop the driver's own background monitoring of the unreachable deployment.
            await connection.close().catch(() => undefined);
            throw new MongoStartupError(deadline, attempt, err);
          }
          opts.logger.warn({ err, attempt, retryInMs: delay }, 'mongo connection failed');
          await sleep(delay);
        }
      }
    },
    async close() {
      closed = true;
      wake?.();
      await connection.close();
    },
  };
}

export function mongoReadiness(connection: Connection): ReadinessCheck {
  return {
    name: 'mongo',
    check: async () => {
      const db = connection.db;
      if (connection.readyState !== mongoose.ConnectionStates.connected || !db) {
        throw new Error('mongo not connected');
      }
      await db.admin().ping();
    },
  };
}
