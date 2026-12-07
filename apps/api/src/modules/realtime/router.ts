import { CONTRACTS } from '@resolve/shared';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Bind } from '../../http/contract-route.js';
import { AppError } from '../../http/errors.js';
import { tenantContext } from '../../http/middleware/auth.js';
import { createRateLimiter } from '../../http/middleware/rate-limit.js';
import type { RealtimeHub } from './hub.js';
import { eventsRepository } from './repository.js';

/** Replay window (ADR-0008): at most this many events; beyond it the client gets `reset`. */
export const REPLAY_LIMIT = 1_000;
/** Bytes one reconnect may replay before the client is told to resync (review H3). */
export const REPLAY_MAX_BYTES = 2 * 1024 * 1024;
const RETRY_MS = 3_000;
/** A replay that has not finished by then (client not reading) ends the stream (re-review RM3). */
export const REPLAY_DEADLINE_MS = 30_000;
/** Stream opens one user may make in a minute (reconnect storms replay history, review H3). */
export const STREAM_OPENS_PER_MINUTE = 30;

/**
 * The allowance under the test-only limit scale (AUTH_RATE_LIMIT_SCALE, refused outside
 * NODE_ENV=test): every page load of the web app opens the member's stream (ADR-0024), and an
 * e2e worker signs all its tests in as one account.
 */
export function streamOpensPerMinute(scale: number): number {
  return Math.max(1, Math.round(STREAM_OPENS_PER_MINUTE * scale));
}

/** `exp` of the (already verified) bearer JWT, so the stream ends when the token does. */
function tokenExpiry(header: string | undefined): number {
  const token = /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1] ?? '';
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as {
      exp?: unknown;
    };
    if (typeof payload.exp === 'number') return payload.exp * 1000;
  } catch {
    // fall through: verified tokens always carry exp; be conservative otherwise
  }
  return Date.now() + 60_000;
}

function parseLastEventId(raw: string | string[] | undefined): number | null {
  if (raw === undefined) return null;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === '') return null;
  if (!/^\d{1,15}$/.test(value)) {
    throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
      { path: 'headers.last-event-id', message: 'must be a non-negative integer event id' },
    ]);
  }
  return Number(value);
}

/** `sub` of the (already verified) bearer JWT: the reconnect limiter's key. */
function tokenSubject(header: string | undefined): string {
  const token = /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1] ?? '';
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { sub?: unknown };
    if (typeof payload.sub === 'string') return payload.sub;
  } catch {
    // fall through
  }
  return 'unknown';
}

export function registerRealtimeRoutes(
  bind: Bind,
  deps: {
    hub: RealtimeHub;
    connection: Connection;
    logger: Logger;
    /** Stream opens per user per minute (reconnect storms replay history, review H3). */
    reconnectsPerMinute?: number;
  },
): void {
  const reconnects = createRateLimiter({
    name: 'sse-reconnect',
    windowMs: 60_000,
    limit: deps.reconnectsPerMinute ?? STREAM_OPENS_PER_MINUTE,
    key: (req) => tokenSubject(req.headers.authorization),
  });
  bind(CONTRACTS.streamEvents, [reconnects], async (_input, req, res) => {
    const ctx = tenantContext(res);
    if (ctx.principal.kind !== 'user' || !ctx.role) {
      throw AppError.forbidden('Event streams need a signed-in member');
    }
    const lastEventId = parseLastEventId(req.headers['last-event-id']);
    const refusal = deps.hub.canOpen(ctx.workspaceId, ctx.principal.userId);
    if (refusal) {
      res.set('Retry-After', refusal === 'draining' ? '1' : '10');
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        refusal === 'user'
          ? 'Too many open event streams for this user'
          : 'Event streaming is at capacity; retry shortly',
      );
    }

    // A reconnect that may replay takes a replay slot BEFORE the stream starts, so a full
    // instance answers 503 + Retry-After instead of queueing reconnects without bound (RM3).
    let release: (() => void) | null = null;
    if (lastEventId !== null) {
      release = await deps.hub.acquireReplay();
      if (!release) {
        res.set('Retry-After', '5');
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Event replay is busy; retry shortly');
      }
    }
    const releaseSlot = () => {
      release?.();
      release = null;
    };

    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      // nginx: never buffer the stream (Cloudflare streams Function responses as-is).
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    req.socket.setNoDelay(true);

    const sub = deps.hub.register({
      workspaceId: ctx.workspaceId,
      userId: ctx.principal.userId,
      sessionId: ctx.principal.sessionId,
      role: ctx.role,
      res,
      expiresAt: tokenExpiry(req.headers.authorization),
    });
    req.on('close', () => {
      sub.close('client');
      releaseSlot();
    });
    sub.write(`retry: ${String(RETRY_MS)}\n\n`);

    try {
      const events = eventsRepository(deps.connection, ctx.workspaceId);
      const head = await events.head();
      const reset = (reason: 'retention' | 'ahead_of_head' | 'replay_limit', at: number) => {
        sub.lastSeq = at;
        sub.write(
          `id: ${String(at)}\nevent: reset\ndata: ${JSON.stringify({ reason, headSeq: at })}\n\n`,
        );
      };
      if (lastEventId === null) {
        sub.lastSeq = head;
      } else if (lastEventId > head) {
        reset('ahead_of_head', head);
      } else if (head - lastEventId > REPLAY_LIMIT) {
        reset('replay_limit', head);
      } else {
        // Streamed replay (review H3): events come from a cursor in small batches, writes wait
        // for the socket to drain, and the total is capped in events and bytes, so a paused or
        // slow client never makes the instance hold its whole backlog in memory.
        try {
          sub.lastSeq = lastEventId;
          const deadline = Date.now() + REPLAY_DEADLINE_MS;
          let expected = lastEventId + 1;
          let bytes = 0;
          let outcome: 'complete' | 'retention' | 'replay_limit' = 'complete';
          const cursor = events.cursorAfter(lastEventId, REPLAY_LIMIT);
          try {
            for await (const e of cursor) {
              if (sub.isClosed) break;
              if (e.seq !== expected) {
                outcome = 'retention';
                break;
              }
              expected++;
              bytes += sub.deliver(e);
              if (bytes > REPLAY_MAX_BYTES) {
                outcome = 'replay_limit';
                break;
              }
              if (sub.isBlocked) {
                const left = deadline - Date.now();
                if (left <= 0 || !(await sub.drained(left))) {
                  sub.close('slow_consumer');
                  break;
                }
              }
            }
          } finally {
            await cursor.close();
          }
          if (outcome === 'complete' && expected - 1 < head) outcome = 'retention';
          if (outcome !== 'complete') reset(outcome, Math.max(head, sub.lastSeq));
        } finally {
          releaseSlot();
        }
      }
      releaseSlot();
      if (sub.isClosed) return;
      sub.write(
        `id: ${String(sub.lastSeq)}\nevent: ready\ndata: ${JSON.stringify({ headSeq: sub.lastSeq })}\n\n`,
      );
      sub.goLive();
    } catch (err) {
      releaseSlot();
      deps.logger.error({ err, workspaceId: ctx.workspaceId }, 'sse replay failed');
      sub.close('stream_gap');
    }
  });
}
