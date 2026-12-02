import { get, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync, gzipSync } from 'node:zlib';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/test-app.js';

/*
 * Response compression (Render bandwidth) and Cache-Control on API responses (P2-L6):
 * JSON is compressed, SSE streams are never buffered by an encoder, already-encoded bodies are
 * left alone, and API responses are not stored by browsers or proxies.
 */

const big = {
  items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'lorem ipsum dolor' })),
};
const stopped: (() => void)[] = [];

function testRouter() {
  const r = express.Router();
  r.get('/big', (_req, res) => {
    res.json(big);
  });
  r.get('/small', (_req, res) => {
    res.json({ ok: true });
  });
  r.get('/cached', (_req, res) => {
    res.set('Cache-Control', 'private, max-age=5').json(big);
  });
  r.get('/precompressed', (_req, res) => {
    res
      .set({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
      .send(gzipSync(JSON.stringify(big)));
  });
  r.get('/events', (req, res) => {
    // Same headers as modules/realtime: an event stream that stays open.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    res.write(`event: ready\ndata: ${JSON.stringify({ pad: 'x'.repeat(2_000) })}\n\n`);
    const timer = setInterval(() => res.write(': heartbeat\n\n'), 50);
    const stop = () => {
      clearInterval(timer);
      res.end();
    };
    stopped.push(stop);
    req.on('close', stop);
  });
  // An event stream without no-transform must not be compressed either.
  r.get('/events-plain', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${'y'.repeat(4_000)}\n\n`);
    req.on('close', () => res.end());
    stopped.push(() => res.end());
  });
  return r;
}

const app = buildTestApp({ routes: [{ path: '/t', router: testRouter() }] });
let server: Server;
let base = '';

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  for (const stop of stopped) stop();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

/** The bytes on the wire (no client-side decoding). */
function rawGet(
  path: string,
  headers: Record<string, string>,
): Promise<{ headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get(`${base}${path}`, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({ headers: res.headers, body: Buffer.concat(chunks) });
      });
    }).on('error', reject);
  });
}

describe('response compression', () => {
  it('gzips JSON above the threshold for clients that accept it', async () => {
    const { headers, body } = await rawGet('/api/v1/t/big', { 'Accept-Encoding': 'gzip' });
    expect(headers['content-encoding']).toBe('gzip');
    expect(headers.vary).toMatch(/Accept-Encoding/i);
    expect(body.length).toBeLessThan(JSON.stringify(big).length / 4);
    expect(JSON.parse(gunzipSync(body).toString())).toEqual(big);
  });

  it('uses brotli when preferred, and identity when the client accepts no encoding', async () => {
    const br = await fetch(`${base}/api/v1/t/big`, { headers: { 'Accept-Encoding': 'br' } });
    expect(br.headers.get('content-encoding')).toBe('br');
    expect(await br.json()).toEqual(big);
    const plain = await request(app).get('/api/v1/t/big').set('Accept-Encoding', 'identity');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body).toEqual(big);
  });

  it('leaves small responses and already-encoded bodies alone', async () => {
    const small = await request(app).get('/api/v1/t/small').set('Accept-Encoding', 'gzip');
    expect(small.headers['content-encoding']).toBeUndefined();
    const pre = await fetch(`${base}/api/v1/t/precompressed`, {
      headers: { 'Accept-Encoding': 'gzip, br' },
    });
    expect(pre.headers.get('content-encoding')).toBe('gzip'); // single layer, not br over gzip
    expect(await pre.json()).toEqual(big); // fetch decodes exactly one layer
  });

  it('never compresses an SSE stream: frames arrive while the stream stays open', async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/v1/t/events`, {
      headers: { Accept: 'text/event-stream', 'Accept-Encoding': 'gzip, deflate, br' },
      signal: controller.signal,
    });
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(res.headers.get('content-encoding')).toBeNull();
    const reader = (res.body as ReadableStream<Uint8Array>)
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let text = '';
    const started = Date.now();
    while (!(text.includes('event: ready') && text.includes(': heartbeat'))) {
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended early');
      text += value;
      if (Date.now() - started > 3_000) throw new Error('frames were buffered');
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const plain = new AbortController();
    const res2 = await fetch(`${base}/api/v1/t/events-plain`, {
      headers: { 'Accept-Encoding': 'gzip' },
      signal: plain.signal,
    });
    expect(res2.headers.get('content-encoding')).toBeNull();
    plain.abort();
  });
});

describe('Cache-Control on API responses (P2-L6)', () => {
  it('marks API JSON no-store by default, keeps a route’s own policy, and covers errors', async () => {
    const ok = await request(app).get('/api/v1/t/small');
    expect(ok.headers['cache-control']).toBe('no-store');
    const cached = await request(app).get('/api/v1/t/cached');
    expect(cached.headers['cache-control']).toBe('private, max-age=5');
    const missing = await request(app).get('/api/v1/nope');
    expect(missing.status).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    const health = await request(app).get('/health');
    expect(health.headers['cache-control']).toBe('no-store');
  });
});
