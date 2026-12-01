import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { storageUsageModel } from '../../src/infra/storage/storage-quota.js';
import {
  API,
  bearer,
  createUser,
  resetDatabase,
  startStores,
  stopStores,
  UA,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { startTicketingInstance, type TicketingInstance } from '../helpers/ticketing.js';

/*
 * Release security RS-H2: per-workspace byte quotas by tier, atomic under concurrency, a
 * platform guard that admits only verified workspaces near the limit and nothing close to it,
 * and a reconciliation that corrects the ledger to the real bytes.
 */

const KB = 1024;
let stores: Stores;
let inst: TicketingInstance;
let usedBytes = 0;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    storage: {
      limits: { tiers: { unverified: 64 * KB, demo: 64 * KB, verified: 256 * KB } },
      platform: { platformBytes: 1_000_000, admissionRatio: 0.8, readOnlyRatio: 0.95 },
      measure: () => Promise.resolve(usedBytes),
    },
  });
}, 60_000);

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

beforeEach(async () => {
  usedBytes = 0;
  await inst.api.storage?.guard.check();
  await resetDatabase(stores.db);
});

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;
const ticket = (u: TestUser, chars: number) =>
  request(inst.app)
    .post(`${ws(u)}/tickets`)
    .set(bearer(u.accessToken))
    .send({
      subject: 'Large request',
      customer: { email: 'customer@example.com' },
      text: 'x'.repeat(chars),
    });

const ledger = async (u: TestUser) =>
  (await storageUsageModel(stores.mongo.connection).findById(u.workspaceId).lean())?.bytes ?? 0;

describe('storage quotas (RS-H2)', () => {
  it('stops an unverified workspace at its tier limit with 413 STORAGE_QUOTA_EXCEEDED', async () => {
    const owner = await createUser(inst, { verify: false });
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 6; i++) {
      last = await ticket(owner, 20_000);
      statuses.push(last.status);
    }
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    expect(statuses.filter((s) => s === 201).length).toBeLessThan(4);
    expect(last?.status).toBe(413);
    expect(last?.body).toMatchObject({
      error: { code: 'QUOTA_EXCEEDED', reason: 'STORAGE_QUOTA_EXCEEDED' },
    });
    expect(await ledger(owner)).toBeLessThanOrEqual(64 * KB);
  });

  it('gives a verified workspace the larger tier', async () => {
    const owner = await createUser(inst);
    let created = 0;
    for (let i = 0; i < 6; i++) if ((await ticket(owner, 20_000)).status === 201) created++;
    expect(created).toBe(6);
    expect(await ledger(owner)).toBeGreaterThan(64 * KB);
  });

  it('never passes the limit under concurrent writes', async () => {
    const owner = await createUser(inst, { verify: false });
    const results = await Promise.all(Array.from({ length: 12 }, () => ticket(owner, 10_000)));
    const ok = results.filter((r) => r.status === 201).length;
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThan(12);
    expect(results.every((r) => r.status === 201 || r.status === 413)).toBe(true);
    expect(await ledger(owner)).toBeLessThanOrEqual(64 * KB);
  });

  it('platform admission control: only verified workspaces write; no new tenants', async () => {
    const verified = await createUser(inst);
    const unverified = await createUser(inst, { verify: false });
    usedBytes = 850_000;
    await expect(inst.api.storage?.guard.check()).resolves.toBe('admission');

    const refused = await ticket(unverified, 100);
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ error: { reason: 'STORAGE_PLATFORM_FULL' } });
    expect((await ticket(verified, 100)).status).toBe(201);

    const create = await request(inst.app)
      .post(`${API}/workspaces`)
      .set(bearer(verified.accessToken))
      .send({ name: 'Second desk' });
    expect(create.status).toBe(503);
    expect(create.body).toMatchObject({ error: { reason: 'STORAGE_PLATFORM_FULL' } });

    // Sign-up answers 202 at once (enumeration safety) but creates nothing while restricted.
    const email = `blocked.${String(Date.now())}@example.com`;
    const signup = await request(inst.app).post(`${API}/auth/signup`).set('User-Agent', UA).send({
      email,
      password: 'correct horse battery staple',
      displayName: 'Blocked',
      workspaceName: 'Blocked desk',
    });
    expect(signup.status).toBe(202);
    await inst.api.background.drain();
    const login = await request(inst.app)
      .post(`${API}/auth/login`)
      .set('User-Agent', UA)
      .send({ email, password: 'correct horse battery staple' });
    expect(login.status).toBe(401);
  });

  it('read-only near the limit refuses every charged write, and recovers', async () => {
    const verified = await createUser(inst);
    usedBytes = 960_000;
    await expect(inst.api.storage?.guard.check()).resolves.toBe('read_only');
    const refused = await ticket(verified, 100);
    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBeDefined();
    usedBytes = 100_000;
    await expect(inst.api.storage?.guard.check()).resolves.toBe('ok');
    expect((await ticket(verified, 100)).status).toBe(201);
  });

  it('reconciliation rewrites the ledger to the real bytes', async () => {
    const owner = await createUser(inst);
    expect((await ticket(owner, 5_000)).status).toBe(201);
    const charged = await ledger(owner);
    expect(charged).toBeGreaterThan(5_000);
    await storageUsageModel(stores.mongo.connection).updateOne(
      { _id: owner.workspaceId },
      { $set: { bytes: 10_000_000 } },
    );
    await inst.api.storage?.reconcile();
    const real = await ledger(owner);
    expect(real).toBeGreaterThan(5_000);
    expect(real).toBeLessThan(charged * 2);
  });
});
