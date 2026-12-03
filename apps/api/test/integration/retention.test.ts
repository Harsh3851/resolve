import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pruneAuditLog } from '../../src/infra/retention/audit-retention.js';
import { RetentionSweeper } from '../../src/infra/retention/sweeper.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { kbPlatformSystemRepository } from '../../src/modules/kb/system-repository.js';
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
import { silentLogger } from '../helpers/test-app.js';
import { startTicketingInstance, type TicketingInstance } from '../helpers/ticketing.js';

/*
 * Release security RS-M3: soft-deleted workspaces are purged after the grace period (Mongo and
 * MySQL, the audit log kept), account deletion with the sole-owner rule, and the token and job
 * retention sweeps.
 */

const DAY = 86_400_000;
let stores: Stores;
let inst: TicketingInstance;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores);
}, 60_000);

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

beforeEach(async () => {
  await resetDatabase(stores.db);
});

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;
const sweeper = (now: Date) =>
  new RetentionSweeper({
    connection: stores.mongo.connection,
    db: stores.db,
    logger: silentLogger,
    now: () => now,
  });
const mongoCount = (collection: string, filter: object) =>
  stores.mongo.connection.db?.collection(collection).countDocuments(filter) ?? Promise.resolve(-1);
const mysqlRows = (table: 'workspaces' | 'memberships' | 'audit_logs' | 'users', where: object) =>
  runAsSystem('test read', async () => {
    let q = stores.db.selectFrom(table).selectAll();
    for (const [k, v] of Object.entries(where)) q = q.where(k as never, '=', v as never);
    return (await q.execute()).length;
  });

async function withTicket(owner: TestUser): Promise<void> {
  const res = await request(inst.app)
    .post(`${ws(owner)}/tickets`)
    .set(bearer(owner.accessToken))
    .send({ subject: 'Hello', customer: { email: 'c@example.com' }, text: 'Help me please' });
  expect(res.status).toBe(201);
}

describe('workspace purge (RS-M3)', () => {
  it('purges a deleted workspace only after the grace period, keeping the audit log', async () => {
    const owner = await createUser(inst);
    await withTicket(owner);
    const slug = (
      (await request(inst.app).get(ws(owner)).set(bearer(owner.accessToken))).body as {
        slug: string;
      }
    ).slug;
    const del = await request(inst.app)
      .delete(ws(owner))
      .set(bearer(owner.accessToken))
      .send({ confirmSlug: slug, password: PASSWORD });
    expect(del.status).toBe(204);

    const early = await sweeper(new Date(Date.now() + 29 * DAY)).runOnce();
    expect(early.purgedWorkspaces).toEqual([]);
    expect(await mongoCount('tickets', { workspaceId: owner.workspaceId })).toBe(1);

    const late = await sweeper(new Date(Date.now() + 31 * DAY)).runOnce();
    expect(late.purgedWorkspaces).toEqual([owner.workspaceId]);
    expect(await mongoCount('tickets', { workspaceId: owner.workspaceId })).toBe(0);
    expect(await mongoCount('messages', { workspaceId: owner.workspaceId })).toBe(0);
    expect(await mongoCount('events', { workspaceId: owner.workspaceId })).toBe(0);
    expect(await mysqlRows('workspaces', { id: owner.workspaceId })).toBe(0);
    expect(await mysqlRows('memberships', { workspace_id: owner.workspaceId })).toBe(0);
    expect(await mysqlRows('audit_logs', { workspace_id: owner.workspaceId })).toBeGreaterThan(0);
    // The owner's account survives the workspace.
    expect(await mysqlRows('users', { id: owner.userId })).toBe(1);
  });

  it('removes expired session tokens and old dead jobs', async () => {
    await createUser(inst);
    const before = await runAsSystem('test', () =>
      stores.db.selectFrom('refresh_tokens').select('id').execute(),
    );
    expect(before.length).toBeGreaterThan(0);
    await stores.mongo.connection.db?.collection('jobs').insertOne({
      type: 'test.dead',
      status: 'dead',
      workspaceId: null,
      finishedAt: new Date(Date.now() - 40 * DAY),
    });
    const run = await sweeper(new Date(Date.now() + 120 * DAY)).runOnce();
    expect(run.refreshTokens).toBe(before.length);
    expect(run.deadJobs).toBeGreaterThanOrEqual(1);
    expect(await mongoCount('jobs', { type: 'test.dead' })).toBe(0);
  });
});

describe('audit retention (RS-M3)', () => {
  it('prunes only entries older than the cutoff, and only under the retention reason', async () => {
    const owner = await createUser(inst);
    const entries = await mysqlRows('audit_logs', { workspace_id: owner.workspaceId });
    expect(entries).toBeGreaterThan(0);
    await expect(
      runAsSystem('some other reason', () =>
        stores.db.deleteFrom('audit_logs').where('audit_logs.id', '=', 'x').execute(),
      ),
    ).rejects.toThrow();
    expect(await pruneAuditLog(stores.db, new Date(Date.now() - 400 * DAY))).toBe(0);
    expect(await pruneAuditLog(stores.db, new Date(Date.now() + 1_000), 2)).toBeGreaterThanOrEqual(
      entries,
    );
    expect(await mysqlRows('audit_logs', { workspace_id: owner.workspaceId })).toBe(0);
  });
});

describe('account deletion (RS-M3)', () => {
  const deleteAccount = (u: TestUser, body: object) =>
    request(inst.app).delete(`${API}/auth/me`).set(bearer(u.accessToken)).send(body);

  it('needs the typed email and the password', async () => {
    const user = await createUser(inst);
    expect(
      (await deleteAccount(user, { confirmEmail: 'x@example.com', password: PASSWORD })).status,
    ).toBe(400);
    expect(
      (await deleteAccount(user, { confirmEmail: user.email, password: 'wrong password!!' }))
        .status,
    ).toBe(403);
    expect(await mysqlRows('users', { id: user.userId })).toBe(1);
  });

  it('deletes the user and their solo workspace; sign-in then fails', async () => {
    const user = await createUser(inst);
    await withTicket(user);
    const res = await deleteAccount(user, {
      confirmEmail: user.email.toUpperCase(),
      password: PASSWORD,
    });
    expect(res.status).toBe(204);
    expect(await mysqlRows('users', { id: user.userId })).toBe(0);
    const login = await request(inst.app)
      .post(`${API}/auth/login`)
      .set('User-Agent', UA)
      .send({ email: user.email, password: PASSWORD });
    expect(login.status).toBe(401);
    // The workspace is soft-deleted now and purged after the grace period.
    const purged = await sweeper(new Date(Date.now() + 31 * DAY)).runOnce();
    expect(purged.purgedWorkspaces).toContain(user.workspaceId);
    expect(await mongoCount('tickets', { workspaceId: user.workspaceId })).toBe(0);
  });

  it('refuses a sole owner of a shared workspace, and removes a plain membership', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const refused = await deleteAccount(owner, { confirmEmail: owner.email, password: PASSWORD });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { reason: 'LAST_OWNER' } });
    expect(await mysqlRows('users', { id: owner.userId })).toBe(1);

    const left = await deleteAccount(agent, { confirmEmail: agent.email, password: PASSWORD });
    expect(left.status).toBe(204);
    expect(await mysqlRows('memberships', { workspace_id: owner.workspaceId })).toBe(1);
    expect(await mysqlRows('workspaces', { id: owner.workspaceId })).toBe(1);
  });

  it("removes the KB embedding slice counters of the account, every day, nobody else's", async () => {
    const user = await createUser(inst);
    const other = await createUser(inst);
    const conn = stores.mongo.connection;
    const today = new Date();
    const yesterday = new Date(today.getTime() - DAY);
    for (const id of [user.userId, other.userId]) {
      expect(await kbPlatformSystemRepository.reserveOwnerEmbeddings(conn, id, 5, 100, today)).toBe(
        true,
      );
    }
    await kbPlatformSystemRepository.reserveOwnerEmbeddings(conn, user.userId, 3, 100, yesterday);
    const res = await deleteAccount(user, { confirmEmail: user.email, password: PASSWORD });
    expect(res.status).toBe(204);
    expect(await mongoCount('kb_platform_usage', { _id: { $regex: user.userId } })).toBe(0);
    expect(await kbPlatformSystemRepository.ownerUsage(conn, other.userId, today)).toBe(5);
  });
});
