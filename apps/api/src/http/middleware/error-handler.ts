import type { ApiError } from '@resolve/shared';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError } from '../errors.js';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.path} not found`));
};

interface HttpLikeError {
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
  expose?: unknown;
}

/** Maps errors raised by body-parser and other http-errors producers onto safe AppErrors. */
function normalise(err: unknown): AppError | undefined {
  if (err instanceof AppError) return err;
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as HttpLikeError;
  if (e.type === 'entity.parse.failed')
    return new AppError(400, 'MALFORMED_JSON', 'Malformed JSON body');
  if (e.type === 'entity.too.large')
    return new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  const status = typeof e.status === 'number' ? e.status : e.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500 && e.expose === true) {
    return new AppError(status, 'BAD_REQUEST', 'Bad request');
  }
  return undefined;
}

/**
 * Central error handler. Client-safe errors keep their code and message; everything else
 * becomes a generic 500. Stacks and internal messages are logged, never sent.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const known = normalise(err);
  // genReqId always yields a string; other ReqId shapes are not echoed to clients.
  const requestId = typeof req.id === 'string' ? req.id : undefined;
  if (known) {
    if (known.status >= 500) req.log.error({ err }, 'request failed');
    const body: ApiError = {
      error: {
        code: known.code,
        message: known.message,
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
