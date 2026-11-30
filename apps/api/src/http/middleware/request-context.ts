import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { pinoHttp, type HttpLogger } from 'pino-http';

export const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PROBE_PATHS = new Set(['/health', '/ready']);

/** Only these request headers are logged; everything else (credentials, signatures) is dropped. */
export const LOGGED_HEADERS = [
  'user-agent',
  'content-type',
  'content-length',
  'x-request-id',
  'x-forwarded-for',
  'x-resolve-client-ip',
] as const;

/** Query parameters whose values are replaced in logged URLs (verify/reset/CSAT links etc.). */
const SENSITIVE_QUERY =
  /^(token|code|sig|signature|key|secret|password|access_token|refresh_token)$/i;

/** Path segments that are bearer secrets (CSAT survey links, Phase 6 review L1). */
const SECRET_PATH = /^(\/api\/v1\/csat\/)[^/?]+/;

export function redactUrl(url: string | undefined): string {
  if (!url) return '';
  url = url.replace(SECRET_PATH, '$1[REDACTED]');
  const q = url.indexOf('?');
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  for (const name of [...params.keys()]) {
    if (SENSITIVE_QUERY.test(name)) params.set(name, '[REDACTED]');
  }
  return `${url.slice(0, q)}?${params.toString()}`;
}

/** Reuses a well-formed inbound X-Request-Id (from the proxy) or mints a UUID, and echoes it. */
export function resolveRequestId(req: IncomingMessage, res: ServerResponse): string {
  const inbound = req.headers[REQUEST_ID_HEADER];
  const id = typeof inbound === 'string' && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
  res.setHeader('X-Request-Id', id);
  return id;
}

interface LoggedReq {
  id: unknown;
  method: unknown;
  url?: string;
  headers: Record<string, unknown>;
}

/** Structured access logging with request ids; probes are not access-logged. */
export function requestContext(logger: Logger): HttpLogger {
  return pinoHttp({
    logger,
    genReqId: resolveRequestId,
    autoLogging: { ignore: (req) => PROBE_PATHS.has((req.url ?? '').split('?')[0] ?? '') },
    customLogLevel: (_req, res, err) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    serializers: {
      req: (req: LoggedReq) => {
        const headers: Record<string, unknown> = {};
        for (const name of LOGGED_HEADERS) {
          if (req.headers[name] !== undefined) headers[name] = req.headers[name];
        }
        return { id: req.id, method: req.method, url: redactUrl(req.url), headers };
      },
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
    },
  });
}
