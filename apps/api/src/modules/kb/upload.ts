import { AsyncResource } from 'node:async_hooks';
import { safeFileName } from '@resolve/shared';
import busboy from 'busboy';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { clientGone } from '../../http/client-gone.js';
import { AppError } from '../../http/errors.js';
import type { UploadedFile } from './ingest/extract.js';

/**
 * Streaming multipart parser for uploads (KB documents, widget attachments). Mounted after
 * authentication and authorisation (route-specific middleware), so unauthenticated callers never
 * get a body parsed. Enforces: one file part (`field`), at most `maxBytes` (413 as soon as the
 * limit is crossed; exactly `maxBytes` is accepted), a few small text fields, no compressed request
 * bodies (no decompression bombs), a body that keeps arriving (idle timeout) and finishes in time
 * (deadline), and a clean base file name (UTF-8, no control or bidi characters). The parsed file
 * is left in `res.locals.kbUpload`; text fields go to `req.body` for the contract's zod
 * validation.
 */
/** Uploads buffered and processed at once per process (2 MiB each, review M8). */
export const MAX_UPLOADS_IN_FLIGHT = 4;
let inFlight = 0;
/** Shared upload slots held now (diagnostics and tests). */
export const kbUploadsInFlight = (): number => inFlight;

export interface UploadOptions {
  /**
   * Take a slot of the process-wide pool (default). Widget uploads pass false: they have their own
   * per-workspace and per-client slots (widget/upload-gate.ts), so visitors cannot hold the
   * slots every tenant's KB uploads need.
   */
  sharedSlots?: boolean;
  /** Most bytes of one text field (UTF-8; default 2 000). */
  fieldBytes?: number;
  /** The body must make progress at least this often (default 15 s). */
  idleMs?: number;
  /** The whole body must arrive within this (default 120 s). */
  deadlineMs?: number;
}

/** A file name as stored and shown (base name, UTF-8 NFC, no control or bidi characters). */
export function cleanFileName(raw: string, fallback = 'upload'): string {
  return safeFileName(raw, fallback);
}

export function kbUpload(
  field: string,
  maxBytes: number,
  opts: UploadOptions = {},
): RequestHandler {
  const sharedSlots = opts.sharedSlots ?? true;
  const idleMs = opts.idleMs ?? 15_000;
  const deadlineMs = opts.deadlineMs ?? 120_000;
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
        // RFC 7578 names are UTF-8 (busboy's default is latin1: `résumé.pdf` came out garbled).
        defParamCharset: 'utf8',
        limits: {
          files: 1,
          // One byte over the limit, so a file of exactly `maxBytes` is accepted (checked below).
          fileSize: maxBytes + 1,
          fields: 10,
          fieldSize: opts.fieldBytes ?? 2_000,
          parts: 12,
          headerPairs: 50,
        },
      });
    } catch {
      next(new AppError(400, 'BAD_REQUEST', 'Malformed multipart body'));
      return;
    }

    if (sharedSlots) {
      if (inFlight >= MAX_UPLOADS_IN_FLIGHT) {
        res.set('Retry-After', '5');
        next(
          new AppError(503, 'SERVICE_UNAVAILABLE', 'Too many uploads in progress; retry shortly'),
        );
        return;
      }
      inFlight++;
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        inFlight--;
      };
      res.once('close', release);
      req.once('close', () => {
        if (!req.complete) release();
      });
      // The client hung up before this ran (during sign-in checks): 'close' has fired already.
      if (clientGone(req, res)) {
        release();
        return;
      }
    }
    const fields: Record<string, string> = {};
    let file: UploadedFile | undefined;
    let tooLarge = false;
    let failed: AppError | undefined;
    let done = false;

    // busboy emits from the socket's data events, outside this request's async context: bind
    // the continuation to it so the route keeps its tenant scope (a file larger than one socket
    // chunk otherwise reached the service with no scope and failed with a 500).
    const proceed = AsyncResource.bind(next);
    // A slow or stalled body would hold its slot and memory (Node's own request timeout is 5
    // minutes): it gets 408 and the connection is closed once the answer is out.
    const timers: { idle?: NodeJS.Timeout; deadline?: NodeJS.Timeout } = {};
    const stopTimers = () => {
      clearTimeout(timers.deadline);
      clearTimeout(timers.idle);
    };
    const finish = (err?: AppError) => {
      if (done) return;
      done = true;
      stopTimers();
      req.off('data', touch);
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

    const timeout = () => {
      res.once('finish', () => req.socket.destroy());
      finish(AppError.withReason(408, 'BAD_REQUEST', 'UPLOAD_TIMEOUT', 'The upload took too long'));
    };
    function touch() {
      clearTimeout(timers.idle);
      timers.idle = setTimeout(timeout, idleMs);
    }
    timers.deadline = setTimeout(timeout, deadlineMs);
    touch();
    req.on('data', touch);

    bb.on('file', (name, stream, info) => {
      if (name !== field || file) {
        stream.resume();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          tooLarge = true;
          return;
        }
        chunks.push(c);
      });
      stream.on('limit', () => {
        tooLarge = true;
        stream.resume();
      });
      stream.on('close', () => {
        if (tooLarge) return;
        file = {
          filename: cleanFileName(info.filename ?? ''),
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
