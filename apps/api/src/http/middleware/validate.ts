import type { NextFunction, Request, Response } from 'express';
import type * as z from 'zod';
import { AppError } from '../errors.js';

interface Schemas<B extends z.ZodType, Q extends z.ZodType, P extends z.ZodType> {
  body?: B;
  query?: Q;
  params?: P;
}

export interface Validated<B, Q, P> {
  body: B;
  query: Q;
  params: P;
}

/**
 * Validates body/query/params with zod and stores the parsed (typed, stripped) values on
 * `res.locals.validated`. Express 5 makes `req.query` read-only, so handlers must read the
 * parsed values from there, never the raw request.
 */
export function validate<
  B extends z.ZodType = z.ZodUnknown,
  Q extends z.ZodType = z.ZodUnknown,
  P extends z.ZodType = z.ZodUnknown,
>(schemas: Schemas<B, Q, P>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const issues: { path: string; message: string }[] = [];
    const out: Record<string, unknown> = {};
    for (const part of ['body', 'query', 'params'] as const) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part]);
      if (result.success) {
        out[part] = result.data;
      } else {
        for (const issue of result.error.issues) {
          issues.push({
            path: [part, ...issue.path.map(String)].join('.'),
            message: issue.message,
          });
        }
      }
    }
    if (issues.length > 0) {
      next(new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', issues));
      return;
    }
    res.locals['validated'] = out;
    next();
  };
}

export function validated<B = unknown, Q = unknown, P = unknown>(
  res: Response,
): Validated<B, Q, P> {
  return res.locals['validated'] as Validated<B, Q, P>;
}
