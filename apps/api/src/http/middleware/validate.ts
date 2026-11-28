import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type * as z from 'zod';
import { AppError } from '../errors.js';

export interface RouteSchemas {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
  headers?: z.ZodType;
}

type Out<S> = S extends z.ZodType ? z.output<S> : undefined;

/** Parsed request parts; types are inferred from the schemas passed to `route()`. */
export interface RouteInput<S extends RouteSchemas> {
  body: Out<S['body']>;
  query: Out<S['query']>;
  params: Out<S['params']>;
  headers: Out<S['headers']>;
}

const PARTS = ['body', 'query', 'params', 'headers'] as const;

/**
 * Builds a handler that validates body/query/params/headers with zod and passes the parsed,
 * typed, stripped values to `handler`. Express 5 makes `req.query` read-only and raw values
 * are untrusted, so handlers receive only the parsed input.
 */
export function route<S extends RouteSchemas>(
  schemas: S,
  handler: (input: RouteInput<S>, req: Request, res: Response) => void | Promise<void>,
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const issues: { path: string; message: string }[] = [];
    const input: Record<string, unknown> = {};
    for (const part of PARTS) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part]);
      if (result.success) {
        input[part] = result.data;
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
    await handler(input as unknown as RouteInput<S>, req, res);
  };
}
