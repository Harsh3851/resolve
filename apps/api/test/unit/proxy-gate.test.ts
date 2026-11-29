import { apiErrorSchema } from '@resolve/shared';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/test-app.js';

const SECRET = 's'.repeat(40);

describe('proxy gate (ADR-0016)', () => {
  const echoIp = express.Router();
  echoIp.get('/', (req, res) => {
    res.json({ ip: req.ip });
  });
  const app = buildTestApp(
    { routes: [{ path: '/whoami', router: echoIp }] },
    { proxySecret: SECRET, rateLimit: { windowMs: 60_000, maxPerIp: 2 } },
  );

  it('rejects direct traffic without the shared secret', async () => {
    const res = await request(app).get('/api/v1/whoami').expect(403);
    expect(apiErrorSchema.parse(res.body).error.code).toBe('FORBIDDEN');
    await request(app)
      .get('/api/v1/whoami')
      .set('X-Resolve-Proxy-Secret', 'wrong')
      .set('X-Resolve-Client-IP', '203.0.113.9')
      .expect(403);
  });

  it('rejects a valid secret without a valid client IP', async () => {
    await request(app).get('/api/v1/whoami').set('X-Resolve-Proxy-Secret', SECRET).expect(403);
    await request(app)
      .get('/api/v1/whoami')
      .set('X-Resolve-Proxy-Secret', SECRET)
      .set('X-Resolve-Client-IP', 'not-an-ip')
      .expect(403);
  });

  it('uses the proxy-supplied client IP for req.ip and rate limiting', async () => {
    const via = (ip: string) =>
      request(app)
        .get('/api/v1/whoami')
        .set('X-Resolve-Proxy-Secret', SECRET)
        .set('X-Resolve-Client-IP', ip)
        .set('X-Forwarded-For', '198.51.100.1');
    expect((await via('203.0.113.9')).body).toEqual({ ip: '203.0.113.9' });
    expect((await via('203.0.113.9')).status).toBe(200);
    expect((await via('203.0.113.9')).status).toBe(429);
    expect((await via('203.0.113.10')).status).toBe(200);
  });

  it('keeps probes reachable for platform health checks', async () => {
    await request(app).get('/health').expect(200);
    await request(app).get('/ready').expect(200);
  });

  it('is a pass-through when no secret is configured (development)', async () => {
    await request(buildTestApp()).get('/api/v1/nope').expect(404);
  });
});
