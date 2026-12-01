/**
 * Cloudflare Pages Function proxy: the browser talks to ONE origin (the Pages host) and
 * /api/* + /health are streamed to the Render API (ADR-0016). Same-origin keeps the refresh /
 * CSRF cookie design first-party (ADR-0006). The API only trusts requests carrying the shared
 * secret, and takes the client IP from X-Resolve-Client-IP (set here from CF-Connecting-IP).
 */
export interface ProxyEnv {
  /** https origin of the API service, e.g. https://resolve-api.onrender.com */
  API_ORIGIN?: string;
  /** Same value as the API's PROXY_SHARED_SECRET (>= 32 chars). */
  PROXY_SHARED_SECRET?: string;
  /** Request body cap in bytes (default 12 MiB, matching nginx client_max_body_size). */
  MAX_BODY_BYTES?: string;
  /**
   * Time allowed until upstream response headers (default 75 s: a Render free cold start takes
   * about a minute, measured; the browser's first request after 15 idle minutes waits for it).
   */
  UPSTREAM_TIMEOUT_MS?: string;
}

export interface ProxyDeps {
  fetch?: typeof fetch;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);
/** Client-supplied identity/forwarding headers are never trusted or forwarded. */
const SPOOFABLE =
  /^(x-forwarded-.*|x-real-ip|forwarded|x-resolve-.*|true-client-ip|x-request-id|cf-.*|cdn-loop)$/i;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * The operator kill switch (ADR-0018) authenticates with this header. It is forwarded ONLY on
 * the operator API, so no other route ever sees a client-chosen `x-resolve-*` value
 * (release security RS-M2). The API checks the token itself (named SHA-256 allowlist).
 */
const OPERATOR_HEADER = 'x-resolve-operator-token';
const OPERATOR_PATH = /^\/api\/v1\/ops(\/|$)/;
const DEFAULT_MAX_BODY = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 75_000;

function envelope(status: number, code: string, message: string, requestId: string): Response {
  return new Response(JSON.stringify({ error: { code, message, requestId } }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-request-id': requestId,
    },
  });
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Plain-http upstreams are allowed only for local development (wrangler pages dev). */
function upstreamOrigin(raw: string | undefined): URL | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.protocol === 'https:' || (url.protocol === 'http:' && local) ? url : undefined;
  } catch {
    return undefined;
  }
}

class BodyTooLargeError extends Error {}

/** Counts streamed request bytes and fails the upload once the cap is exceeded (chunked bodies). */
function byteLimit(max: number, onExceeded: () => void): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > max) {
        onExceeded();
        controller.error(new BodyTooLargeError('request body too large'));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

export async function proxyToApi(
  request: Request,
  env: ProxyEnv,
  deps: ProxyDeps = {},
): Promise<Response> {
  const inboundId = request.headers.get('x-request-id');
  const requestId = inboundId && SAFE_REQUEST_ID.test(inboundId) ? inboundId : crypto.randomUUID();

  const origin = upstreamOrigin(env.API_ORIGIN);
  const secret = env.PROXY_SHARED_SECRET ?? '';
  if (!origin || secret.length < 32) {
    return envelope(502, 'SERVICE_UNAVAILABLE', 'API proxy is not configured', requestId);
  }
  const clientIp = request.headers.get('cf-connecting-ip');
  if (!clientIp) return envelope(400, 'BAD_REQUEST', 'Missing client address', requestId);

  const maxBody = positiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY);
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBody) {
    return envelope(413, 'PAYLOAD_TOO_LARGE', 'Request body too large', requestId);
  }

  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, origin);
  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name.toLowerCase()) && !SPOOFABLE.test(name)) headers.set(name, value);
  });
  const operatorToken = request.headers.get(OPERATOR_HEADER);
  if (operatorToken !== null && OPERATOR_PATH.test(url.pathname)) {
    headers.set(OPERATOR_HEADER, operatorToken);
  }
  headers.set('x-resolve-client-ip', clientIp);
  headers.set('x-resolve-proxy-secret', secret);
  headers.set('x-forwarded-proto', 'https');
  headers.set('x-forwarded-host', url.host);
  headers.set('x-request-id', requestId);
  // Ask the API for gzip (it compresses JSON, never SSE): that is the leg billed against Render's
  // bandwidth. fetch() decodes the body (Workers and Node alike), so the response below drops
  // Content-Encoding/Content-Length and the edge re-encodes for the browser.
  headers.set('accept-encoding', 'gzip');

  let tooLarge = false;
  // Read through a function: the flag is set asynchronously by the byte-limit stream.
  const bodyTooLarge = () => tooLarge;
  const hasBody = request.body !== null && request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody
    ? request.body.pipeThrough(
        byteLimit(maxBody, () => {
          tooLarge = true;
        }),
      )
    : null;

  // The timeout only covers the wait for response headers; streamed bodies (SSE) are not cut.
  const controller = new AbortController();
  const timer = setTimeout(
    () => {
      controller.abort();
    },
    positiveInt(env.UPSTREAM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  );
  let upstream: Response;
  try {
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
      signal: controller.signal,
      ...(body ? { duplex: 'half' } : {}),
    };
    upstream = await (deps.fetch ?? fetch)(target, init);
  } catch {
    if (bodyTooLarge())
      return envelope(413, 'PAYLOAD_TOO_LARGE', 'Request body too large', requestId);
    if (controller.signal.aborted) {
      return envelope(504, 'SERVICE_UNAVAILABLE', 'API did not respond in time', requestId);
    }
    return envelope(502, 'SERVICE_UNAVAILABLE', 'API is unreachable', requestId);
  } finally {
    clearTimeout(timer);
  }

  const responseHeaders = new Headers();
  // fetch() already decoded a compressed body: forwarding its Content-Encoding (or the encoded
  // Content-Length) would make the browser decode twice or truncate.
  const decoded = upstream.headers.has('content-encoding');
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (decoded && (lower === 'content-encoding' || lower === 'content-length')) return;
    if (!HOP_BY_HOP.has(lower) || lower === 'content-length') {
      responseHeaders.append(name, value);
    }
  });
  // getSetCookie keeps multiple Set-Cookie headers separate (forEach would join them).
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length > 0) {
    responseHeaders.delete('set-cookie');
    for (const c of cookies) responseHeaders.append('set-cookie', c);
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
