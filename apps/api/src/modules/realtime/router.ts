import { CONTRACTS } from '@resolve/shared';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Bind } from '../../http/contract-route.js';
import { AppError } from '../../http/errors.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { RealtimeHub } from './hub.js';
import { eventsRepository } from './repository.js';

/** Replay window (ADR-0008): at most this many events; beyond it the client gets `reset`. */
export const REPLAY_LIMIT = 1_000;
const RETRY_MS = 3_000;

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

export function registerRealtimeRoutes(
  bind: Bind,
  deps: { hub: RealtimeHub; connection: Connection; logger: Logger },
): void {
  bind(CONTRACTS.streamEvents, [], async (_input, req, res) => {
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
    });
    sub.write(`retry: ${String(RETRY_MS)}\n\n`);

    try {
      const events = eventsRepository(deps.connection, ctx.workspaceId);
      const head = await events.head();
      if (lastEventId === null) {
        sub.lastSeq = head;
      } else if (lastEventId > head) {
        sub.lastSeq = head;
        sub.write(
          `id: ${String(head)}\nevent: reset\ndata: ${JSON.stringify({ reason: 'ahead_of_head', headSeq: head })}\n\n`,
        );
      } else {
        const missed = await events.after(lastEventId, REPLAY_LIMIT + 1);
        const first = missed[0];
        const gap =
          missed.length > REPLAY_LIMIT ||
          (first !== undefined && first.seq !== lastEventId + 1) ||
          (first === undefined && head > lastEventId);
        if (gap) {
          sub.lastSeq = Math.max(head, missed.at(-1)?.seq ?? 0);
          sub.write(
            `id: ${String(sub.lastSeq)}\nevent: reset\ndata: ${JSON.stringify({ reason: 'retention', headSeq: sub.lastSeq })}\n\n`,
          );
        } else {
          sub.lastSeq = lastEventId;
          for (const e of missed) sub.deliver(e);
        }
      }
      sub.write(
        `id: ${String(sub.lastSeq)}\nevent: ready\ndata: ${JSON.stringify({ headSeq: sub.lastSeq })}\n\n`,
      );
      sub.goLive();
    } catch (err) {
      deps.logger.error({ err, workspaceId: ctx.workspaceId }, 'sse replay failed');
      sub.close('stream_gap');
    }
  });
}
