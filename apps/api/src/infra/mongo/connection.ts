import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { ReadinessCheck } from '../readiness.js';

// Reject unknown query fields and strip `$`-operators from user-supplied filter objects
// (NoSQL operator injection). Code that needs operators builds them explicitly.
mongoose.set('strictQuery', true);
mongoose.set('sanitizeFilter', true);

export interface MongoOptions {
  uri: string;
  /** Build indexes from schemas on startup. Off in production, where indexes are synced explicitly. */
  autoIndex: boolean;
  logger: Logger;
  maxBackoffMs?: number;
}

export interface MongoHandle {
  readonly connection: Connection;
  /** Connects, retrying with capped exponential backoff until connected or closed. */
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
      for (let attempt = 1; !isClosed(); attempt++) {
        try {
          await connection.openUri(opts.uri, {
            autoIndex: opts.autoIndex,
            serverSelectionTimeoutMS: 5_000,
            maxPoolSize: 20,
          });
          opts.logger.info({ attempt }, 'mongo connected');
          return;
        } catch (err) {
          if (isClosed()) return;
          const delay = Math.min(maxBackoff, 500 * 2 ** (attempt - 1));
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
