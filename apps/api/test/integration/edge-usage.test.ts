import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { EdgeUsageMonitor } from '../../src/observability/edge-usage.js';
import { startStores, stopStores, type Stores } from '../helpers/api-harness.js';

/* Release security RS-M5: the Pages Functions daily quota is counted and alerted on. */

let stores: Stores;
beforeAll(async () => {
  stores = await startStores();
}, 60_000);
afterAll(async () => {
  await stopStores(stores);
});

const SECRET = 's'.repeat(40);

describe('Pages Functions quota (RS-M5)', () => {
  it('counts only requests that came through the proxy, /health included', async () => {
    let counted = 0;
    const app = createApp({
      config: {
        trustProxy: false,
        corsOrigins: ['https://app.example'],
        rateLimit: { windowMs: 60_000, maxPerIp: 1_000 },
        readinessTimeoutMs: 500,
        proxySecret: SECRET,
      },
      logger: pino({ level: 'silent' }),
      version: 'test',
      readiness: [],
      isDraining: () => false,
      onEdgeRequest: () => counted++,
    });
    const proxied = { 'x-resolve-proxy-secret': SECRET, 'x-resolve-client-ip': '203.0.113.7' };
    await request(app).get('/health').set(proxied);
    await request(app).get('/api/v1/nothing').set(proxied);
    await request(app).get('/health');
    await request(app).get('/api/v1/nothing').set({ 'x-resolve-proxy-secret': 'wrong' });
    expect(counted).toBe(2);
  });

  it('alerts once per threshold per UTC day, across flushes', async () => {
    const alerts: string[] = [];
    let now = new Date('2026-12-01T10:00:00Z');
    const monitor = new EdgeUsageMonitor(
      stores.mongo.connection,
      { dailyLimit: 100, now: () => now },
      undefined,
      (key) => alerts.push(key),
    );
    for (let i = 0; i < 69; i++) monitor.count();
    expect(await monitor.flush()).toBe(69);
    expect(alerts).toEqual([]);
    monitor.count();
    expect(await monitor.flush()).toBe(70);
    for (let i = 0; i < 5; i++) monitor.count();
    await monitor.flush();
    expect(alerts).toEqual(['edge-quota:0.7']);
    for (let i = 0; i < 20; i++) monitor.count();
    expect(await monitor.flush()).toBe(95);
    expect(alerts).toEqual(['edge-quota:0.7', 'edge-quota:0.9']);
    // A new UTC day starts from zero.
    now = new Date('2026-12-02T00:00:05Z');
    monitor.count();
    expect(await monitor.flush()).toBe(1);
    expect(alerts).toHaveLength(2);
  });

  it('the Pages output routes only the API through the Function', () => {
    const routes = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../../web/public/_routes.json', import.meta.url)),
        'utf8',
      ),
    ) as { include: string[]; exclude: string[] };
    expect(routes.include).toEqual(['/api/*', '/health']);
  });
});
