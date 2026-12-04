import { randomUUID } from 'node:crypto';
import mongoose, { Schema, type Connection, type Model } from 'mongoose';
import type { Logger } from 'pino';
import type { NotificationReadEvent } from '@resolve/shared';
import { runAsSystem } from '../tenancy/context.js';
import { markSystemSchema } from './tenancy-plugin.js';

/**
 * Cluster-wide invalidation signals (ADR-0007 item 7). Every API instance watches the
 * `system_events` collection and evicts its membership/identity caches, so a revocation on one
 * instance takes effect on all of them within about a second (30 s cache TTL if the stream is
 * down).
 */
export type SystemEvent =
  | { type: 'membership.changed'; workspaceId: string; userId: string }
  | { type: 'user.disabled'; userId: string }
  | { type: 'user.changed'; userId: string }
  | { type: 'sessions.revoked'; userId: string; familyIds: string[] | 'all' }
  | { type: 'workspace.deleted'; workspaceId: string }
  | { type: 'api_key.revoked'; workspaceId: string; keyId: string }
  /**
   * A member's own read receipt (ADR-0024), for their open event streams on every instance. It
   * stays out of the workspace event log: no seq, no replay, no write on the shared counter.
   */
  | {
      type: 'notification.read';
      workspaceId: string;
      userId: string;
      change: NotificationReadEvent;
    };

interface SystemEventDoc {
  origin: string;
  event: SystemEvent;
  createdAt: Date;
}

export type SystemEventHandler = (event: SystemEvent) => void;

export interface SystemEventBus {
  /** Publishes to every instance (including this one, which also applies it synchronously). */
  publish(event: SystemEvent): Promise<void>;
  subscribe(handler: SystemEventHandler): void;
  start(): void;
  stop(): Promise<void>;
}

const schema = markSystemSchema(
  new Schema<SystemEventDoc>(
    { origin: String, event: Schema.Types.Mixed, createdAt: Date },
    { collection: 'system_events', versionKey: false },
  ),
);
// Signals are only useful for seconds; keep a day for debugging.
schema.index({ createdAt: 1 }, { expireAfterSeconds: 86_400 });

interface ChangeStreamLike {
  on(event: 'change', listener: (change: { fullDocument?: SystemEventDoc }) => void): unknown;
  on(event: 'error' | 'close', listener: (err?: unknown) => void): unknown;
  close(): Promise<void>;
}

export function createSystemEventBus(connection: Connection, logger: Logger): SystemEventBus {
  const origin = randomUUID();
  const handlers: SystemEventHandler[] = [];
  const model: Model<SystemEventDoc> =
    (connection.models['SystemEvent'] as Model<SystemEventDoc> | undefined) ??
    connection.model<SystemEventDoc>('SystemEvent', schema);
  let stream: ChangeStreamLike | undefined;
  let stopped = true;
  let retry: NodeJS.Timeout | undefined;

  const dispatch = (event: SystemEvent) => {
    for (const h of handlers) {
      try {
        h(event);
      } catch (err) {
        logger.error({ err, eventType: event.type }, 'system event handler failed');
      }
    }
  };

  const open = () => {
    if (stopped || stream) return;
    if (connection.readyState !== mongoose.ConnectionStates.connected) return; // reopened on 'connected'
    try {
      const s = model.watch([
        { $match: { operationType: 'insert' } },
      ]) as unknown as ChangeStreamLike;
      stream = s;
      s.on('change', (change) => {
        const doc = change.fullDocument;
        if (doc && doc.origin !== origin) dispatch(doc.event);
      });
      const reopen = (err?: unknown) => {
        if (stream !== s) return;
        stream = undefined;
        if (stopped) return;
        if (err) logger.warn({ err }, 'system event stream failed; reopening');
        retry = setTimeout(open, 1_000);
        retry.unref();
      };
      s.on('error', reopen);
      s.on('close', () => {
        reopen();
      });
    } catch (err) {
      logger.warn({ err }, 'system event stream could not start; retrying');
      retry = setTimeout(open, 1_000);
      retry.unref();
    }
  };

  connection.on('connected', open);

  return {
    async publish(event) {
      dispatch(event);
      try {
        await runAsSystem('system event publish', () =>
          model.create({ origin, event, createdAt: new Date() }),
        );
      } catch (err) {
        // The change is committed in MySQL and evicted locally; other instances fall back to
        // the 30 s cache TTL. Logged, never reported as success to the stream.
        logger.error({ err, eventType: event.type }, 'system event publish failed');
      }
    },
    subscribe(handler) {
      handlers.push(handler);
    },
    start() {
      stopped = false;
      open();
    },
    async stop() {
      stopped = true;
      if (retry) clearTimeout(retry);
      connection.off('connected', open);
      const s = stream;
      stream = undefined;
      await s?.close().catch(() => undefined);
    },
  };
}
