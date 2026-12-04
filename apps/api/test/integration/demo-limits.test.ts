/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/infra/clock.js';
import { createMongoQuotaStore } from '../../src/infra/mongo/quota-store.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { API, startStores, stopStores, type Stores } from '../helpers/api-harness.js';
import {
  nextIp,
  purgeAllDemos,
  startDemo,
  startDemoInstance,
  type DemoInstance,
} from '../helpers/demo-harness.js';

/**
 * Abuse limits of the live demo: per client prefix (IPv6 /64, IPv4 /32) and network, the daily
 * creation cap, the global concurrency cap (also under simultaneous requests), the per-demo
 * write budget, the Origin requirement and the kill switch.
 */
let stores: Stores;
const instances: DemoInstance[] = [];
const clock = new ManualClock();

function instance(opts: Parameters<typeof startDemoInstance>[1] = {}): DemoInstance {
  const inst = startDemoInstance(stores, { clock, ...opts });
  instances.push(inst);
  return inst;
}

beforeAll(async () => {
  stores = await startStores();
});

afterAll(async () => {
  for (const i of instances) await i.api.stop();
  await stopStores(stores);
});

describe('demo abuse limits', () => {
  it('caps demos per client prefix: addresses inside one IPv6 /64 share a bucket', async () => {
    const inst = instance({ limits: { perPrefixHour: 2 } });
    await inst.api.init();
    await purgeAllDemos(inst);
    expect((await startDemo(inst, '2001:db8:1:1::10')).status).toBe(201);
    expect((await startDemo(inst, '2001:db8:1:1:ffff::20')).status).toBe(201);
    const third = await startDemo(inst, '2001:db8:1:1:abcd::30');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    // The refusal names the limit that was hit; Retry-After is the end of that clock hour.
    expect(third.body.error.reason).toBe('DEMO_LIMIT_HOUR');
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(third.headers['retry-after'])).toBeLessThanOrEqual(3_600);
    // Another subscriber (/64) in the same network is not affected by that bucket.
    expect((await startDemo(inst, '2001:db8:1:2::10')).status).toBe(201);
  });

  it('caps demos per network (IPv4 /24, IPv6 /48) for rotating addresses', async () => {
    const inst = instance({ limits: { perNetworkHour: 2 } });
    await purgeAllDemos(inst);
    expect((await startDemo(inst, '203.0.113.1')).status).toBe(201);
    expect((await startDemo(inst, '203.0.113.2')).status).toBe(201);
    const refused = await startDemo(inst, '203.0.113.3');
    expect(refused.status).toBe(429);
    expect(refused.body.error.reason).toBe('DEMO_LIMIT_HOUR');
    expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(3_600);
    expect((await startDemo(inst, '203.0.114.3')).status).toBe(201);
  });

  it('a daily per-client refusal is named as daily, with the end of the UTC day as Retry-After', async () => {
    const inst = instance({ limits: { perPrefixDay: 1 } });
    await purgeAllDemos(inst);
    expect((await startDemo(inst, '198.51.100.7')).status).toBe(201);
    const at = clock.now().getTime();
    const refused = await startDemo(inst, '198.51.100.7');
    expect(refused.status).toBe(429);
    expect(refused.body.error.reason).toBe('DEMO_LIMIT_DAY');
    expect(refused.body.error.reason).not.toBe('DEMO_LIMIT_HOUR');
    const endOfDay = Math.ceil(((Math.floor(at / 86_400_000) + 1) * 86_400_000 - at) / 1000);
    expect(Math.abs(Number(refused.headers['retry-after']) - endOfDay)).toBeLessThanOrEqual(2);
  });

  it('caps demos per day platform-wide (a refused demo does not count)', async () => {
    const quotas = createMongoQuotaStore(stores.mongo.connection);
    const used = await quotas.peek('demo:created', 86_400_000, clock.now().getTime());
    const capped = instance({ limits: { dailyCreations: used + 1 } });
    await purgeAllDemos(capped);
    expect((await startDemo(capped)).status).toBe(201);
    const refused = await startDemo(capped);
    expect(refused.status).toBe(429);
    expect(refused.body.error.message).toMatch(/demos are used up/);
    expect(refused.body.error.reason).toBe('DEMO_LIMIT_PLATFORM_DAY');
    expect(await quotas.peek('demo:created', 86_400_000, clock.now().getTime())).toBe(used + 1);
  });

  it('caps concurrent demos: simultaneous creations never exceed the slots (503 + Retry-After)', async () => {
    const inst = instance({ limits: { maxConcurrent: 3 } });
    await purgeAllDemos(inst);
    const results = await Promise.all(Array.from({ length: 8 }, () => startDemo(inst, nextIp())));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(3);
    expect(statuses.filter((s) => s === 503)).toHaveLength(5);
    const busy = results.find((r) => r.status === 503);
    expect(Number(busy?.headers['retry-after'])).toBeGreaterThanOrEqual(30);
    const slots = await inst.api.demo.sys.sessions
      .find({ slot: op({ $type: 'number' }) }, { slot: 1 })
      .lean()
      .exec();
    expect(new Set(slots.map((s) => s.slot)).size).toBe(3);
    // Freeing a slot (purge) lets the next visitor in.
    const first = await inst.api.demo.sys.sessions.findOne({ status: 'active' }).lean().exec();
    await inst.api.demo.service.purge(first?._id ?? '', 'test');
    expect((await startDemo(inst)).status).toBe(201);
  });

  it('fair share: a prefix and a network hold only their share of the slots (RS-M7)', async () => {
    const inst = instance({
      limits: { maxConcurrent: 6, perPrefixConcurrent: 2, perNetworkConcurrent: 4 },
    });
    await purgeAllDemos(inst);
    expect((await startDemo(inst, '192.0.2.10')).status).toBe(201);
    expect((await startDemo(inst, '192.0.2.10')).status).toBe(201);
    // A third demo from the same address: refused although global slots remain.
    const third = await startDemo(inst, '192.0.2.10');
    expect(third.status).toBe(429);
    expect(third.body.error.reason).toBe('DEMO_LIMIT_OPEN');
    expect(Number(third.headers['retry-after'])).toBeGreaterThanOrEqual(30);
    // Half the slots (3 of 6) are now taken: the network's share drops from 4 to 2, so a
    // neighbour in the same /24 is refused while another network still gets in.
    expect((await startDemo(inst, '192.0.3.10')).status).toBe(201);
    expect((await startDemo(inst, '192.0.2.11')).status).toBe(429);
    expect((await startDemo(inst, '192.0.4.10')).status).toBe(201);
    const held = await inst.api.demo.sys.sessions
      .find({ slot: op({ $type: 'number' }) })
      .lean()
      .exec();
    expect(held).toHaveLength(4);
  });

  it('caps writes per demo, so one visitor cannot fill the shared free-tier storage', async () => {
    const inst = instance({ limits: { writesPerDemo: 3 } });
    await purgeAllDemos(inst);
    const res = await startDemo(inst);
    expect(res.status).toBe(201);
    const token = res.body.session.accessToken as string;
    const ws = res.body.demo.workspaceId as string;
    const create = () =>
      request(inst.app)
        .post(`${API}/workspaces/${ws}/tickets`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          subject: 'Test',
          text: 'Hello',
          customer: { email: 'someone@example.com', name: 'Someone' },
        });
    for (let i = 0; i < 3; i++) expect((await create()).status).toBe(201);
    const over = await create();
    expect(over.status).toBe(429);
    // Reads keep working.
    const list = await request(inst.app)
      .get(`${API}/workspaces/${ws}/tickets`)
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
  });

  it('needs an allowlisted Origin (other sites cannot start demos for their visitors)', async () => {
    const inst = instance();
    const res = await request(inst.app)
      .post(`${API}/demo/sessions`)
      .set('X-Forwarded-For', nextIp())
      .send({});
    expect(res.status).toBe(403);
    const evil = await request(inst.app)
      .post(`${API}/demo/sessions`)
      .set('Origin', 'https://evil.example')
      .set('X-Forwarded-For', nextIp())
      .send({});
    expect(evil.status).toBe(403);
  });

  it('answers 404 when the demo is switched off', async () => {
    const inst = instance({ limits: { enabled: false } });
    expect((await startDemo(inst)).status).toBe(404);
  });
});
