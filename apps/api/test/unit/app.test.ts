import { apiErrorSchema, healthResponseSchema, readinessResponseSchema } from '@resolve/shared';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { buildTestApp, failingCheck, passingCheck } from '../helpers/test-app.js';

describe('GET /health', () => {
  it('returns the liveness payload without touching dependencies', async () => {
    const app = buildTestApp({ readiness: [failingCheck('mysql')] });
    const res = await request(app).get('/health').expect(200);
    const body = healthResponseSchema.parse(res.body);
    expect(body.version).toBe('9.9.9-test');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('GET /ready', () => {
  it('returns 200 when every dependency is up', async () => {
    const res = await request(buildTestApp()).get('/ready').expect(200);
    const body = readinessResponseSchema.parse(res.body);
    expect(body.status).toBe('ready');
    expect(Object.keys(body.checks).sort()).toEqual(['mongo', 'mysql']);
  });

  it('returns 503 and names the failed dependency without leaking error details', async () => {
    const app = buildTestApp({ readiness: [failingCheck('mysql'), passingCheck('mongo')] });
    const res = await request(app).get('/ready').expect(503);
    const body = readinessResponseSchema.parse(res.body);
    expect(body.status).toBe('not_ready');
    expect(body.checks['mysql']?.status).toBe('down');
    expect(body.checks['mongo']?.status).toBe('up');
    expect(res.text).not.toContain('ECONNREFUSED');
    expect(res.text).not.toContain('10.0.0.7');
  });

  it('treats a hung dependency as down after the readiness timeout', async () => {
    const hung = { name: 'mongo', check: () => new Promise<void>(() => undefined) };
    const app = buildTestApp(
      { readiness: [passingCheck('mysql'), hung] },
      { readinessTimeoutMs: 50 },
    );
    const res = await request(app).get('/ready').expect(503);
    expect(readinessResponseSchema.parse(res.body).checks['mongo']?.status).toBe('down');
  });

  it('returns 503 draining during shutdown', async () => {
    const res = await request(buildTestApp({ isDraining: () => true }))
      .get('/ready')
      .expect(503);
    expect(res.body).toEqual({ status: 'draining', checks: {} });
  });
});

describe('error envelope', () => {
  it('returns 404 NOT_FOUND for unknown routes with a request id and a static message', async () => {
    const res = await request(buildTestApp()).get('/api/v1/<script>alert(1)</script>').expect(404);
    const body = apiErrorSchema.parse(res.body);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toBe('Route not found');
    expect(res.text).not.toContain('script');
    expect(body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('returns 400 MALFORMED_JSON for an unparsable body', async () => {
    const res = await request(buildTestApp())
      .post('/api/v1/anything')
      .set('Content-Type', 'application/json')
      .send('{"broken":')
      .expect(400);
    expect(apiErrorSchema.parse(res.body).error.code).toBe('MALFORMED_JSON');
  });

  it('returns 413 PAYLOAD_TOO_LARGE above the JSON body limit', async () => {
    const res = await request(buildTestApp())
      .post('/api/v1/anything')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ blob: 'x'.repeat(1024 * 1024 + 10) }))
      .expect(413);
    expect(apiErrorSchema.parse(res.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('request id', () => {
  it('generates a UUID when none is supplied', async () => {
    const res = await request(buildTestApp()).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('propagates a well-formed inbound id', async () => {
    const res = await request(buildTestApp()).get('/health').set('X-Request-Id', 'edge-abc.123');
    expect(res.headers['x-request-id']).toBe('edge-abc.123');
  });

  it('replaces an unsafe inbound id (log injection)', async () => {
    const res = await request(buildTestApp()).get('/health').set('X-Request-Id', 'x'.repeat(200));
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('security headers', () => {
  it('sets helmet headers and hides the framework', async () => {
    const res = await request(buildTestApp()).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['strict-transport-security']).toContain('max-age=31536000');
  });
});

describe('CORS allowlist', () => {
  it('allows listed origins with credentials', async () => {
    const res = await request(buildTestApp())
      .get('/api/v1/anything')
      .set('Origin', 'http://localhost:4200');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:4200');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('omits CORS headers for unlisted origins', async () => {
    const res = await request(buildTestApp())
      .get('/api/v1/anything')
      .set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('answers preflight only for listed origins', async () => {
    const ok = await request(buildTestApp())
      .options('/api/v1/tickets')
      .set('Origin', 'http://localhost:4200')
      .set('Access-Control-Request-Method', 'POST');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-methods']).toContain('POST');
    const denied = await request(buildTestApp())
      .options('/api/v1/tickets')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('rate limiting', () => {
  it('returns 429 RATE_LIMITED with RateLimit headers once the per-IP limit is hit', async () => {
    const app = buildTestApp({}, { rateLimit: { windowMs: 60_000, maxPerIp: 2 } });
    await request(app).get('/api/v1/x').expect(404);
    await request(app).get('/api/v1/x').expect(404);
    const res = await request(app).get('/api/v1/x').expect(429);
    expect(apiErrorSchema.parse(res.body).error.code).toBe('RATE_LIMITED');
    expect(res.headers['ratelimit-policy']).toBeDefined();
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('limits CORS preflights too (L1)', async () => {
    const app = buildTestApp({}, { rateLimit: { windowMs: 60_000, maxPerIp: 2 } });
    const preflight = () =>
      request(app)
        .options('/api/v1/tickets')
        .set('Origin', 'http://localhost:4200')
        .set('Access-Control-Request-Method', 'POST');
    expect((await preflight()).status).toBe(204);
    expect((await preflight()).status).toBe(204);
    expect((await preflight()).status).toBe(429);
  });

  it('keys IPv6 clients by /56, so rotating addresses inside a /64 shares one bucket (M3)', async () => {
    const app = buildTestApp({}, { trustProxy: 1, rateLimit: { windowMs: 60_000, maxPerIp: 2 } });
    const from = (ip: string) => request(app).get('/api/v1/x').set('X-Forwarded-For', ip);
    expect((await from('2001:db8:abcd:12::1')).status).toBe(404);
    expect((await from('2001:db8:abcd:12::2')).status).toBe(404);
    expect((await from('2001:db8:abcd:12:ffff::9')).status).toBe(429);
    // A different /56 is a different client.
    expect((await from('2001:db8:abcd:1200::1')).status).toBe(404);
    // IPv4 stays per address.
    expect((await from('198.51.100.7')).status).toBe(404);
  });

  it('never rate limits probes', async () => {
    const app = buildTestApp({}, { rateLimit: { windowMs: 60_000, maxPerIp: 1 } });
    for (let i = 0; i < 5; i++) await request(app).get('/health').expect(200);
  });
});

describe('raw-body routes (M5)', () => {
  it('lets a pre-parser route read raw bytes beyond the JSON limit while JSON stays capped', async () => {
    const inbound = express.Router();
    inbound.post('/', express.raw({ type: '*/*', limit: '10mb' }), (req, res) => {
      const raw = req.body as Buffer;
      res.json({ bytes: raw.length, isBuffer: Buffer.isBuffer(raw) });
    });
    const app = buildTestApp({ rawRoutes: [{ path: '/api/v1/inbound/email', router: inbound }] });
    const big = JSON.stringify({ blob: 'x'.repeat(2 * 1024 * 1024) });
    const res = await request(app)
      .post('/api/v1/inbound/email')
      .set('Content-Type', 'application/json')
      .send(big)
      .expect(200);
    expect(res.body).toEqual({ bytes: Buffer.byteLength(big), isBuffer: true });
    await request(app)
      .post('/api/v1/other')
      .set('Content-Type', 'application/json')
      .send(big)
      .expect(413);
  });
});

describe('readiness single-flight (L3)', () => {
  it('shares one dependency run across concurrent probes and caches it briefly', async () => {
    let calls = 0;
    const slow = {
      name: 'mysql',
      check: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 30));
      },
    };
    const app = buildTestApp({ readiness: [slow] });
    await Promise.all([1, 2, 3, 4, 5].map(() => request(app).get('/ready').expect(200)));
    await request(app).get('/ready').expect(200);
    expect(calls).toBe(1);
  });
});
