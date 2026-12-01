import { AsyncResource } from 'node:async_hooks';
import { basename } from 'node:path';
import busboy from 'busboy';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '../../http/errors.js';
import type { UploadedFile } from './ingest/extract.js';

/**
 * Streaming multipart parser for KB uploads. Mounted after authentication and authorisation
 * (route-specific middleware), so unauthenticated callers never get a body parsed. Enforces:
 * one file part (`field`), at most `maxBytes` (413 as soon as the limit is crossed), a few
 * small text fields, no compressed request bodies (no decompression bombs), and a clean
 * base file name. The parsed file is left in `res.locals.kbUpload`; text fields go to
 * `req.body` for the contract's zod validation.
 */
/** Uploads buffered and processed at once per process (2 MiB each, review M8). */
export const MAX_UPLOADS_IN_FLIGHT = 4;
let inFlight = 0;

export function kbUpload(field: string, maxBytes: number): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const encoding = (req.headers['content-encoding'] ?? 'identity').toLowerCase();
    if (encoding !== 'identity') {
      next(new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Compressed uploads are not accepted'));
      return;
    }
    if (!/^multipart\/form-data\b/i.test(req.headers['content-type'] ?? '')) {
      next(new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the file as multipart/form-data'));
      return;
    }
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > maxBytes + 64 * 1024) {
      res.set('Connection', 'close');
      next(
        new AppError(413, 'PAYLOAD_TOO_LARGE', `Files may be at most ${String(maxBytes)} bytes`),
      );
      return;
    }

    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: req.headers,
        limits: {
          files: 1,
          fileSize: maxBytes,
          fields: 10,
          fieldSize: 2_000,
          parts: 12,
          headerPairs: 50,
        },
      });
    } catch {
      next(new AppError(400, 'BAD_REQUEST', 'Malformed multipart body'));
      return;
    }

    if (inFlight >= MAX_UPLOADS_IN_FLIGHT) {
      res.set('Retry-After', '5');
      next(new AppError(503, 'SERVICE_UNAVAILABLE', 'Too many uploads in progress; retry shortly'));
      return;
    }
    inFlight++;
    res.once('close', () => {
      inFlight--;
    });
    const fields: Record<string, string> = {};
    let file: UploadedFile | undefined;
    let tooLarge = false;
    let failed: AppError | undefined;
    let done = false;

    // busboy emits from the socket's data events, outside this request's async context: bind
    // the continuation to it so the route keeps its tenant scope (a file larger than one socket
    // chunk otherwise reached the service with no scope and failed with a 500).
    const proceed = AsyncResource.bind(next);
    const finish = (err?: AppError) => {
      if (done) return;
      done = true;
      req.unpipe(bb);
      if (err) {
        res.set('Connection', 'close');
        req.resume();
        proceed(err);
        return;
      }
      if (!file) {
        proceed(
          new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
            { path: `body.${field}`, message: 'a file is required' },
          ]),
        );
        return;
      }
      req.body = fields;
      res.locals['kbUpload'] = file;
      proceed();
    };

    bb.on('file', (name, stream, info) => {
      if (name !== field || file) {
        stream.resume();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('data', (c: Buffer) => {
        size += c.length;
        chunks.push(c);
      });
      stream.on('limit', () => {
        tooLarge = true;
        stream.resume();
      });
      stream.on('close', () => {
        if (tooLarge) return;
        const given = info.filename ?? '';
        const raw = given === '' ? 'upload' : given;
        const clean = basename(raw.replace(/\\/g, '/'))
          // eslint-disable-next-line no-control-regex -- strip control characters from the name
          .replace(/[\u0000-\u001F\u007F]/g, '')
          .trim();
        file = {
          filename: clean.slice(0, 255) || 'upload',
          mimeType: info.mimeType || 'application/octet-stream',
          bytes: Buffer.concat(chunks, size),
        };
      });
    });
    bb.on('field', (name, value, info) => {
      if (info.valueTruncated) {
        failed = new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: `body.${name}`, message: 'too long' },
        ]);
        return;
      }
      if (!Object.hasOwn(fields, name) && /^[a-zA-Z]{1,32}$/.test(name)) fields[name] = value;
    });
    const limitHit = () => {
      failed = new AppError(400, 'BAD_REQUEST', 'Too many parts in the upload');
    };
    bb.on('partsLimit', limitHit);
    bb.on('filesLimit', limitHit);
    bb.on('fieldsLimit', limitHit);
    bb.on('error', () => {
      finish(new AppError(400, 'BAD_REQUEST', 'Malformed multipart body'));
    });
    bb.on('close', () => {
      if (tooLarge) {
        finish(
          new AppError(413, 'PAYLOAD_TOO_LARGE', `Files may be at most ${String(maxBytes)} bytes`),
        );
        return;
      }
      finish(failed);
    });
    req.on('aborted', () => {
      finish(new AppError(400, 'BAD_REQUEST', 'Upload aborted'));
    });
    req.pipe(bb);
  };
}
