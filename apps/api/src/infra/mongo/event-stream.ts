import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import { EVENTS_COLLECTION, type EventDoc } from './outbox.js';

/*
 * One change stream per instance on `events` inserts (ADR-0008), fanned out to local SSE
 * subscribers. Raw driver access is confined to infra (ADR-0007): tenant models ban watch().
 *
 * Resilience: the driver already resumes once on resumable errors. When the stream still fails,
 * it is reopened with `startAfter` the last resume token. If that resume fails too (token lost,
 * oplog rolled over) before the new stream confirms itself, events may have been missed:
 * `onGap` closes every local SSE stream so clients reconnect with Last-Event-ID and replay from
 * the `events` collection. Resume tokens live in memory only; a restart is handled the same way.
 */

export interface ChangeStreamLike {
  on(event: 'change', listener: (change: { fullDocument?: unknown }) => void): unknown;
  on(event: 'resumeTokenChanged', listener: (token: unknown) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  close(): Promise<void>;
}

export type WatchFn = (
  pipeline: Record<string, unknown>[],
  options: { startAfter?: unknown; fullDocument?: 'default' },
) => ChangeStreamLike;

export interface EventStreamOptions {
  connection: Connection;
  logger: Logger;
  onEvent: (event: EventDoc) => void;
  /** Called when events may have been missed; the hub closes local streams. */
  onGap: (reason: string) => void;
  /** Injectable for fault tests; defaults to the driver's `collection.watch`. */
  watch?: WatchFn;
  retryMs?: number;
  /** A fresh stream without errors for this long counts as live (default 1.5 s). */
  confirmMs?: number;
}

export interface EventStream {
  start(): void;
  stop(): Promise<void>;
  /** True while a change stream is open. */
  readonly open: boolean;
}

export function createEventStream(opts: EventStreamOptions): EventStream {
  const { connection, logger } = opts;
  const log = logger.child({ component: 'event-stream' });
  const watch: WatchFn =
    opts.watch ??
    ((pipeline, options) => {
      const db = connection.db;
      if (!db) throw new Error('mongo not connected');
      return db.collection(EVENTS_COLLECTION).watch(pipeline, options);
    });
  const retryMs = opts.retryMs ?? 1_000;
  let stream: ChangeStreamLike | undefined;
  let resumeToken: unknown;
  let stopped = true;
  let retry: NodeJS.Timeout | undefined;

  /** Set when a resume failed; reported once a FRESH stream is live (see the header comment). */
  let pendingGap: string | undefined;
  const confirmMs = opts.confirmMs ?? 1_500;

  const scheduleOpen = (delay = retryMs) => {
    if (stopped || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      openStream();
    }, delay);
    retry.unref();
  };

  const resumeFailed = (err: unknown) => {
    log.warn({ err }, 'event stream resume failed; reopening fresh, then closing local streams');
    resumeToken = undefined;
    pendingGap = 'resume failed';
    // Reopen at once: local SSE streams are closed only when the fresh stream is live, so a
    // client that reconnects and replays from `events` cannot miss events committed meanwhile.
    scheduleOpen(0);
  };

  const openStream = () => {
    if (stopped || stream) return;
    if (connection.readyState !== mongoose.ConnectionStates.connected) return; // reopened on 'connected'
    const resuming = resumeToken !== undefined;
    // `confirmed` flips once the new stream proves it works (a token or a change arrives, or it
    // stayed up for `confirmMs` without an error).
    let confirmed = false;
    let s: ChangeStreamLike;
    try {
      s = watch([{ $match: { operationType: 'insert' } }], {
        fullDocument: 'default',
        ...(resuming ? { startAfter: resumeToken } : {}),
      });
    } catch (err) {
      if (resuming) {
        resumeFailed(err);
      } else {
        log.warn({ err }, 'event stream could not open');
        scheduleOpen();
      }
      return;
    }
    stream = s;
    const confirm = () => {
      if (confirmed || stream !== s) return;
      confirmed = true;
      if (pendingGap) {
        const reason = pendingGap;
        pendingGap = undefined;
        opts.onGap(reason);
      }
    };
    const timer = setTimeout(confirm, confirmMs);
    timer.unref();
    s.on('resumeTokenChanged', (token) => {
      resumeToken = token;
      confirm();
    });
    s.on('change', (change) => {
      confirm();
      const doc = change.fullDocument as EventDoc | undefined;
      if (!doc) return;
      try {
        opts.onEvent(doc);
      } catch (err) {
        log.error({ err }, 'event dispatch failed');
      }
    });
    const fail = (err?: unknown) => {
      if (stream !== s) return;
      clearTimeout(timer);
      stream = undefined;
      void s.close().catch(() => undefined);
      if (stopped) return;
      if (resuming && !confirmed) {
        // The resume itself failed: history may be gone. Clients must replay from `events`.
        resumeFailed(err);
        return;
      }
      if (err) log.warn({ err }, 'event stream failed; resuming');
      scheduleOpen();
    };
    s.on('error', fail);
    s.on('close', () => {
      fail();
    });
  };

  const onConnected = () => {
    openStream();
  };

  return {
    get open() {
      return stream !== undefined;
    },
    start() {
      if (!stopped) return;
      stopped = false;
      connection.on('connected', onConnected);
      openStream();
    },
    async stop() {
      stopped = true;
      if (retry) clearTimeout(retry);
      retry = undefined;
      connection.off('connected', onConnected);
      const s = stream;
      stream = undefined;
      await s?.close().catch(() => undefined);
    },
  };
}
