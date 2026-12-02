/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  storageOwnerUsageModel,
  storageUsageModel,
} from '../../src/infra/storage/storage-quota.js';
import {
  addMember,
  API,
  bearer,
  createUser,
  PASSWORD,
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
/** Aggregate cap per owner account: above one verified workspace, below two. */
const OWNER_LIMIT = 384 * KB;
let stores: Stores;
let inst: TicketingInstance;
let usedBytes = 0;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    storage: {
      limits: {
        tiers: { unverified: 64 * KB, demo: 64 * KB, verified: 256 * KB },
        owner: OWNER_LIMIT,
      },
      platform: { platformBytes: 1_000_000, admissionRatio: 0.8, readOnlyRatio: 0.95 },
      measure: () => Promise.resolve(usedBytes),
    },
    // The composed sweeper with a negative grace period: everything soft-deleted is due now.
    retention: { workspaceGraceDays: -1 },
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
const ownerLedger = async (u: TestUser) =>
  (await storageOwnerUsageModel(stores.mongo.connection).findById(u.userId).lean())?.bytes ?? 0;

/** A second workspace of the same owner (same token, another workspace id). */
async function secondWorkspace(u: TestUser, name = 'Second desk'): Promise<TestUser> {
  const res = await request(inst.app)
    .post(`${API}/workspaces`)
    .set(bearer(u.accessToken))
    .send({ name });
  expect(res.status).toBe(201);
  return { ...u, workspaceId: (res.body as { workspace: { id: string } }).workspace.id };
}
/** Soft-deletes a workspace through the API (owner re-authenticates). */
async function softDelete(u: TestUser): Promise<void> {
  const ws = await request(inst.app)
    .get(`${API}/workspaces/${u.workspaceId}`)
    .set(bearer(u.accessToken));
  const res = await request(inst.app)
    .delete(`${API}/workspaces/${u.workspaceId}`)
    .set(bearer(u.accessToken))
    .send({ confirmSlug: (ws.body as { slug: string }).slug, password: PASSWORD });
  expect(res.status).toBe(204);
}
const storageView = (u: TestUser, workspaceId = u.workspaceId) =>
  request(inst.app).get(`${API}/workspaces/${workspaceId}/storage`).set(bearer(u.accessToken));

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

describe('aggregate storage per owner account (P1-3)', () => {
  it('caps the sum of all workspaces of one owner with 413 STORAGE_OWNER_QUOTA_EXCEEDED', async () => {
    const a = await createUser(inst);
    const b = await secondWorkspace(a);
    // Fill A to its own tier limit: the workspace limit answers first there.
    let lastA: request.Response | undefined;
    for (let i = 0; i < 16; i++) {
      lastA = await ticket(a, 20_000);
      if (lastA.status !== 201) break;
    }
    expect(lastA?.body).toMatchObject({
      error: { code: 'QUOTA_EXCEEDED', reason: 'STORAGE_QUOTA_EXCEEDED' },
    });
    // B has plenty of its own allowance left, but the owner's aggregate runs out.
    const statuses: number[] = [];
    let lastB: request.Response | undefined;
    for (let i = 0; i < 12; i++) {
      lastB = await ticket(b, 20_000);
      statuses.push(lastB.status);
      if (lastB.status !== 201) break;
    }
    expect(statuses.filter((x) => x === 201).length).toBeGreaterThan(0);
    expect(lastB?.status).toBe(413);
    expect(lastB?.body).toMatchObject({
      error: { code: 'QUOTA_EXCEEDED', reason: 'STORAGE_OWNER_QUOTA_EXCEEDED' },
    });
    expect(await ledger(b)).toBeLessThan(256 * KB);
    const owner = await ownerLedger(a);
    expect(owner).toBeLessThanOrEqual(OWNER_LIMIT);
    // The refused write gave B's bytes back: both ledgers agree.
    expect(owner).toBe((await ledger(a)) + (await ledger(b)));
    // Another owner is unaffected.
    const other = await createUser(inst);
    expect((await ticket(other, 20_000)).status).toBe(201);
  });

  it('never passes the owner cap under concurrent writes across workspaces, ledgers stay consistent', async () => {
    const a = await createUser(inst);
    const b = await secondWorkspace(a, 'Concurrent B');
    const c = await secondWorkspace(a, 'Concurrent C');
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => ticket([a, b, c][i % 3] ?? a, 20_000)),
    );
    const ok = results.filter((r) => r.status === 201).length;
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThan(30);
    expect(results.every((r) => r.status === 201 || r.status === 413)).toBe(true);
    expect(
      results.some(
        (r) =>
          (r.body as { error?: { reason?: string } }).error?.reason ===
          'STORAGE_OWNER_QUOTA_EXCEEDED',
      ),
    ).toBe(true);
    const owner = await ownerLedger(a);
    expect(owner).toBeLessThanOrEqual(OWNER_LIMIT);
    expect(owner).toBe((await ledger(a)) + (await ledger(b)) + (await ledger(c)));
  });

  it('reconciliation recounts the owner aggregate from the workspaces it owns', async () => {
    const a = await createUser(inst);
    const b = await secondWorkspace(a, 'Recount B');
    expect((await ticket(a, 5_000)).status).toBe(201);
    expect((await ticket(b, 5_000)).status).toBe(201);
    await storageOwnerUsageModel(stores.mongo.connection).updateOne(
      { _id: a.userId },
      { $set: { bytes: OWNER_LIMIT } },
    );
    expect((await ticket(a, 100)).status).toBe(413);
    await inst.api.storage?.reconcile();
    const owner = await ownerLedger(a);
    expect(owner).toBe((await ledger(a)) + (await ledger(b)));
    expect(owner).toBeLessThan(64 * KB);
    expect((await ticket(a, 100)).status).toBe(201);
  });

  it('a soft-deleted workspace stays charged to its owner until the purge gives the bytes back (review M2/M3)', async () => {
    const a = await createUser(inst);
    const b = await secondWorkspace(a, 'Purged B');
    expect((await ticket(a, 5_000)).status).toBe(201);
    expect((await ticket(b, 5_000)).status).toBe(201);
    await softDelete(b);
    // Its data is still in the cluster: the daily recount keeps charging it to the account.
    await inst.api.storage?.reconcile();
    const aBytes = await ledger(a);
    const bBytes = await ledger(b);
    expect(bBytes).toBeGreaterThan(0);
    expect(await ownerLedger(a)).toBe(aBytes + bBytes);
    expect(await inst.api.storage?.quota.chargedWorkspaceCount(a.userId)).toBe(2);
    // The real purge path (composed retention sweeper) hands the bytes back.
    const run = await inst.api.retention?.runOnce();
    expect(run?.purgedWorkspaces).toContain(b.workspaceId);
    expect(await ownerLedger(a)).toBe(aBytes);
    expect(
      await storageUsageModel(stores.mongo.connection).findById(b.workspaceId).lean(),
    ).toBeNull();
    expect(await inst.api.storage?.quota.chargedWorkspaceCount(a.userId)).toBe(1);
  });

  it('deleting and recreating a workspace does not lift the owner cap (review M3)', async () => {
    const a = await createUser(inst);
    const b = await secondWorkspace(a, 'Full B');
    // Fill B to its tier limit, then delete it: the owner aggregate keeps those bytes.
    while ((await ticket(b, 20_000)).status === 201) {
      /* fill */
    }
    const charged = await ownerLedger(a);
    await softDelete(b);
    await inst.api.storage?.reconcile();
    expect(await ownerLedger(a)).toBeGreaterThanOrEqual(charged - 1_024);
    const c = await secondWorkspace(a, 'Fresh C');
    let accepted = 0;
    while ((await ticket(c, 20_000)).status === 201) accepted++;
    // C only gets what the aggregate has left, not a fresh tier allowance on top of B's data.
    expect(await ownerLedger(a)).toBeLessThanOrEqual(OWNER_LIMIT);
    expect((await ledger(a)) + (await ledger(c)) + charged).toBeGreaterThan(OWNER_LIMIT - 21_000);
    expect(accepted).toBeLessThan(Math.ceil((256 * KB) / 20_000));
  });

  it('reconciliation drops the aggregate of an account that owns nothing; real owners stay', async () => {
    const a = await createUser(inst);
    expect((await ticket(a, 5_000)).status).toBe(201);
    const gone = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
    await storageOwnerUsageModel(stores.mongo.connection).updateOne(
      { _id: gone },
      { $set: { bytes: 4_096 } },
      { upsert: true },
    );
    await inst.api.storage?.reconcile();
    const ids = await inst.api.storage?.quota.ownerLedgerIds();
    expect(ids).not.toContain(gone);
    expect(ids).toContain(a.userId);
    expect(await ownerLedger(a)).toBe(await ledger(a));
  });

  it('account deletion removes the account aggregate and leaves other owners alone', async () => {
    const a = await createUser(inst);
    const other = await createUser(inst);
    expect((await ticket(a, 5_000)).status).toBe(201);
    expect((await ticket(other, 5_000)).status).toBe(201);
    expect(await ownerLedger(a)).toBeGreaterThan(0);
    const res = await request(inst.app)
      .delete(`${API}/auth/me`)
      .set(bearer(a.accessToken))
      .send({ confirmEmail: a.email, password: PASSWORD });
    expect(res.status).toBe(204);
    expect(
      await storageOwnerUsageModel(stores.mongo.connection).findById(a.userId).lean(),
    ).toBeNull();
    expect(await ownerLedger(other)).toBeGreaterThan(0);
  });
});

describe('GET /workspaces/:id/storage', () => {
  it('shows the owner their workspace, their aggregate and the platform state', async () => {
    const a = await createUser(inst);
    const b = await secondWorkspace(a, 'View B');
    expect((await ticket(a, 5_000)).status).toBe(201);
    const res = await storageView(a);
    expect(res.status).toBe(200);
    const used = await ledger(a);
    expect(res.body).toEqual({
      workspace: { usedBytes: used, quotaBytes: 256 * KB, tier: 'verified' },
      // B holds nothing yet, so only A is charged to the account.
      owner: { usedBytes: used, quotaBytes: OWNER_LIMIT, workspaces: 1 },
      availableBytes: 256 * KB - used,
      platform: { state: 'normal', writesAllowed: true },
      reconciledAt: null,
    });
    // B is empty: the smaller of its own and the owner's remaining allowance applies.
    const viewB = await storageView(a, b.workspaceId);
    expect(viewB.body.availableBytes).toBe(Math.min(256 * KB, OWNER_LIMIT - used));
    expect((await ticket(b, 1_000)).status).toBe(201);
    expect((await storageView(a)).body.owner.workspaces).toBe(2);
  });

  it('authorisation: admins see no owner aggregate; agents and viewers get 403; outsiders 404', async () => {
    const owner = await createUser(inst);
    const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
    const coOwner = await addMember(inst, owner, owner.workspaceId, 'owner');
    const outsider = await createUser(inst);

    // The owner fills another workspace: an admin here must not be able to work out the
    // owner's aggregate from availableBytes (review L4).
    const other = await secondWorkspace(owner, 'Elsewhere');
    for (let i = 0; i < 7; i++) expect((await ticket(other, 20_000)).status).toBe(201);
    const asAdmin = await storageView(admin);
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.owner).toBeNull();
    expect(asAdmin.body.workspace.tier).toBe('verified');
    expect(asAdmin.body.availableBytes).toBe(256 * KB - (await ledger(owner)));
    const asOwner = await storageView(owner);
    expect(asOwner.body.availableBytes).toBeLessThan(asAdmin.body.availableBytes as number);
    const asCoOwner = await storageView(coOwner);
    expect(asCoOwner.status).toBe(200);
    expect(asCoOwner.body.owner).toBeNull();
    expect((await storageView(agent)).status).toBe(403);
    expect((await storageView(viewer)).status).toBe(403);
    // Another tenant cannot read this workspace's numbers, even as an owner elsewhere.
    expect((await storageView(outsider, owner.workspaceId)).status).toBe(404);
    // Without a session: 401. An API key is not accepted on this route.
    expect(
      (await request(inst.app).get(`${API}/workspaces/${owner.workspaceId}/storage`)).status,
    ).toBe(401);
    const key = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
      .set(bearer(owner.accessToken))
      .send({ name: 'storage probe', scopes: ['workspace.read'] });
    expect(key.status).toBe(201);
    const withKey = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/storage`)
      .set(bearer((key.body as { secret: string }).secret));
    expect(withKey.status).toBe(401);
  });

  it('reports restricted and read-only platform states without platform byte counts', async () => {
    const verified = await createUser(inst);
    const unverified = await createUser(inst, { verify: false });
    usedBytes = 850_000;
    await inst.api.storage?.guard.check();
    const u = await storageView(unverified);
    expect(u.body.platform).toEqual({ state: 'restricted', writesAllowed: false });
    expect(u.body.availableBytes).toBe(0);
    expect(u.body.workspace).toMatchObject({ tier: 'unverified', quotaBytes: 64 * KB });
    const v = await storageView(verified);
    expect(v.body.platform).toEqual({ state: 'restricted', writesAllowed: true });
    expect(v.body.availableBytes).toBeGreaterThan(0);
    usedBytes = 960_000;
    await inst.api.storage?.guard.check();
    const ro = await storageView(verified);
    expect(ro.body.platform).toEqual({ state: 'read_only', writesAllowed: false });
    expect(ro.body.availableBytes).toBe(0);
    expect(JSON.stringify(ro.body)).not.toContain('960000');
  });
});
