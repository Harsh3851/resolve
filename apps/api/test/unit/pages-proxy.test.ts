import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { proxyToApi, type ProxyEnv } from '../../../web/functions/_lib/proxy.js';

// The Pages Function runs on Workers; Node 22 provides the same fetch/streams APIs.
let upstream: Server;
let origin: string;
let lastRequest: {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: string;
};

const routes: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
  '/api/v1/echo': (_req, res) => {
    res.setHeader('Set-Cookie', [
      '__Secure-rs_rt=a; Path=/api/v1/auth; HttpOnly; Secure',
      '__Host-rs_csrf=b; Path=/; Secure',
    ]);
    res.setHeader('Connection', 'keep-alive');
    res.end(JSON.stringify({ ok: true }));
  },
  '/api/v1/slow': () => undefined, // never answers
  '/api/v1/redirect': (_req, res) => {
    res.writeHead(302, { Location: 'https://evil.example/' }).end();
  },
  '/api/v1/gzipped': (_req, res) => {
    const body = gzipSync(JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => i) }));
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Content-Length': String(body.length),
    });
    res.end(body);
  },
  '/api/v1/events': (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('id: 1\ndata: first\n\n');
    setTimeout(() => res.end('id: 2\ndata: second\n\n'), 300);
  },
};

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      lastRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      };
      const path = (req.url ?? '').split('?')[0] ?? '';
      (routes[path] ?? ((_q, r: ServerResponse) => r.end('{}')))(req, res);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterAll(() => {
  upstream.closeAllConnections();
  upstream.close();
});

const SECRET = 'x'.repeat(40);
const env = (over: Partial<ProxyEnv> = {}): ProxyEnv => ({
  API_ORIGIN: origin,
  PROXY_SHARED_SECRET: SECRET,
  // Generous for a loaded machine (Phase 3 review L6); the 504 test passes a short one.
  UPSTREAM_TIMEOUT_MS: '3000',
  ...over,
});
const req = (path: string, init: RequestInit & { duplex?: 'half' } = {}) =>
  new Request(`https://resolve.pages.dev${path}`, {
    ...init,
    headers: {
      'CF-Connecting-IP': '203.0.113.9',
      ...(init.headers as Record<string, string> | undefined),
    },
  });

describe('Pages Function API proxy (ADR-0016)', () => {
  it('forwards the request with trusted proxy headers and strips spoofed ones', async () => {
    const res = await proxyToApi(
      req('/api/v1/echo?x=1', {
        method: 'POST',
        body: '{"a":1}',
        headers: {
          'Content-Type': 'application/json',
          Cookie: '__Secure-rs_rt=a',
          Authorization: 'Bearer t',
          'X-Forwarded-For': '6.6.6.6',
          'X-Resolve-Client-IP': '6.6.6.6',
          'X-Resolve-Proxy-Secret': 'forged',
          'X-Request-Id': 'edge-1',
        },
      }),
      env(),
    );
    expect(res.status).toBe(200);
    expect(lastRequest).toMatchObject({ method: 'POST', url: '/api/v1/echo?x=1', body: '{"a":1}' });
    const h = lastRequest.headers;
    expect(h['x-resolve-client-ip']).toBe('203.0.113.9');
    expect(h['x-resolve-proxy-secret']).toBe(SECRET);
    expect(h['x-forwarded-for']).toBeUndefined();
    expect(h['x-forwarded-proto']).toBe('https');
    expect(h['x-forwarded-host']).toBe('resolve.pages.dev');
    expect(h['x-request-id']).toBe('edge-1');
    expect(h.cookie).toBe('__Secure-rs_rt=a');
    expect(h.authorization).toBe('Bearer t');
    expect(h['cf-connecting-ip']).toBeUndefined();
    // Both cookies survive as separate headers; hop-by-hop headers are dropped.
    expect(res.headers.getSetCookie()).toHaveLength(2);
    expect(res.headers.get('connection')).toBeNull();
  });

  it('forwards the operator token only on the operator API (RS-M2)', async () => {
    const send = (path: string) =>
      proxyToApi(
        new Request(`https://resolve.pages.dev${path}`, {
          headers: {
            'cf-connecting-ip': '203.0.113.9',
            'x-resolve-operator-token': 'op-token',
            'x-resolve-proxy-secret': 'spoofed',
          },
        }),
        { API_ORIGIN: origin, PROXY_SHARED_SECRET: SECRET },
      );
    await send('/api/v1/ops/mail-pauses');
    expect(lastRequest.headers['x-resolve-operator-token']).toBe('op-token');
    expect(lastRequest.headers['x-resolve-proxy-secret']).toBe(SECRET);
    for (const path of ['/api/v1/echo', '/api/v1/opsx', '/api/v1/auth/me', '/api/v2/ops/x']) {
      await send(path);
      expect(lastRequest.headers['x-resolve-operator-token'], path).toBeUndefined();
    }
  });

  it('asks the API for gzip and delivers the decoded body without stale encoding headers', async () => {
    const res = await proxyToApi(
      req('/api/v1/gzipped', { headers: { 'Accept-Encoding': 'br, zstd' } }),
      env(),
    );
    expect(lastRequest.headers['accept-encoding']).toBe('gzip');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBeNull();
    expect(await res.json()).toEqual({ items: Array.from({ length: 100 }, (_, i) => i) });
  });

  it('defaults the time-to-headers timeout to 75 s (Render cold start is about a minute)', async () => {
    vi.useFakeTimers();
    try {
      // An upstream that only gives up when the proxy aborts it.
      const hang: typeof fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        });
      let settled: Response | undefined;
      const pending = proxyToApi(
        req('/api/v1/echo'),
        { API_ORIGIN: origin, PROXY_SHARED_SECRET: SECRET },
        { fetch: hang },
      ).then((r) => (settled = r));
      await vi.advanceTimersByTimeAsync(74_000);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;
      expect(settled?.status).toBe(504);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces an unsafe request id', async () => {
    await proxyToApi(req('/api/v1/echo', { headers: { 'X-Request-Id': 'x'.repeat(300) } }), env());
    expect(lastRequest.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('enforces the body limit by Content-Length and while streaming', async () => {
    const declared = await proxyToApi(
      req('/api/v1/echo', { method: 'POST', body: 'x'.repeat(2048) }),
      env({ MAX_BODY_BYTES: '1024' }),
    );
    expect(declared.status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(512));
        c.close();
      },
    });
    const chunked = await proxyToApi(
      req('/api/v1/echo', { method: 'POST', body: stream, duplex: 'half' }),
      env({ MAX_BODY_BYTES: '1024' }),
    );
    expect(chunked.status).toBe(413);
    expect(((await chunked.json()) as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });

  it('times out waiting for headers (504) but never cuts a streaming body (SSE)', async () => {
    expect(
      (await proxyToApi(req('/api/v1/slow'), env({ UPSTREAM_TIMEOUT_MS: '150' }))).status,
    ).toBe(504);
    const sse = await proxyToApi(req('/api/v1/events'), env());
    expect(sse.headers.get('content-type')).toBe('text/event-stream');
    expect(await sse.text()).toBe('id: 1\ndata: first\n\nid: 2\ndata: second\n\n');
  });

  it('returns 502 when the API is unreachable and never follows redirects', async () => {
    expect(
      (await proxyToApi(req('/api/v1/echo'), env({ API_ORIGIN: 'http://127.0.0.1:1' }))).status,
    ).toBe(502);
    const redirect = await proxyToApi(req('/api/v1/redirect'), env());
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('https://evil.example/');
  });

  it('refuses to run misconfigured or without a client address', async () => {
    for (const bad of [
      { API_ORIGIN: 'http://api.example.com' },
      { API_ORIGIN: 'not a url' },
      { PROXY_SHARED_SECRET: 'short' },
      { PROXY_SHARED_SECRET: undefined },
    ]) {
      expect((await proxyToApi(req('/api/v1/echo'), env(bad))).status).toBe(502);
    }
    const noIp = new Request('https://resolve.pages.dev/api/v1/echo');
    expect((await proxyToApi(noIp, env())).status).toBe(400);
  });
});
