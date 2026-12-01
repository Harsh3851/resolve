import type { ApiError, ErrorCode } from '@resolve/shared';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { CapacityError } from '../../infra/security/semaphore.js';
import { AppError } from '../errors.js';

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(AppError.notFound('Route not found'));
};

interface HttpLikeError {
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
  expose?: unknown;
}

/** Single mapping from http-errors statuses (body-parser etc.) to client-safe code + message. */
const HTTP_ERROR_MAP: Readonly<
  Record<number, { status: number; code: ErrorCode; message: string }>
> = {
  413: { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' },
  415: { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported content type' },
};

/** Maps errors raised by body-parser and other http-errors producers onto safe AppErrors. */
function normalise(err: unknown): AppError | undefined {
  if (err instanceof AppError) return err;
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as HttpLikeError;
  if (e.type === 'entity.parse.failed') {
    return new AppError(400, 'MALFORMED_JSON', 'Malformed JSON body');
  }
  const status = typeof e.status === 'number' ? e.status : e.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500 && e.expose === true) {
    const mapped = HTTP_ERROR_MAP[status];
    if (mapped) return new AppError(mapped.status, mapped.code, mapped.message);
    return new AppError(400, 'BAD_REQUEST', 'Bad request');
  }
  return undefined;
}

/**
 * Central error handler. Client-safe errors keep their code and message; everything else
 * becomes a generic 500. Stacks and internal messages are logged, never sent.
 */
function isPoolQueueFull(err: unknown): boolean {
  return err instanceof Error && err.message === 'Queue limit reached.';
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  // mysql2's bounded pool queue (db.ts queueLimit) is overload too, not an internal error (RL4).
  if (isPoolQueueFull(err)) err = new CapacityError('database pool queue is full', 2);
  if (err instanceof CapacityError) {
    // Overload (bounded queues): tell clients when to retry instead of letting latency grow.
    res.set('Retry-After', String(err.retryAfterSeconds));
  } else if (err instanceof AppError && err.status === 503) {
    // Client-safe 503s may say when to retry (platform storage guard, RS-H2).
    const after = (err as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    if (typeof after === 'number') res.set('Retry-After', String(after));
  }
  const known =
    err instanceof CapacityError
      ? new AppError(503, 'SERVICE_UNAVAILABLE', 'The service is busy; retry shortly')
      : normalise(err);
  // genReqId always yields a string; other ReqId shapes are not echoed to clients.
  const requestId = typeof req.id === 'string' ? req.id : undefined;
  if (known) {
    if (known.status >= 500) req.log.error({ err }, 'request failed');
    const body: ApiError = {
      error: {
        code: known.code,
        message: known.message,
        ...(known.reason ? { reason: known.reason } : {}),
        ...(requestId ? { requestId } : {}),
        ...(known.details ? { details: [...known.details] } : {}),
      },
    };
    res.status(known.status).json(body);
    return;
  }
  req.log.error({ err }, 'unhandled error');
  const body: ApiError = {
    error: {
      code: 'INTERNAL',
      message: 'Internal server error',
      ...(requestId ? { requestId } : {}),
    },
  };
  res.status(500).json(body);
};
