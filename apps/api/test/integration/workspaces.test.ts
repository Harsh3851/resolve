/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { memberListResponseSchema, workspaceListResponseSchema } from '@resolve/shared';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import {
  addMember,
  API,
  bearer,
  createUser,
  eventually,
  PASSWORD,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';

let stores: Stores;
let inst: Instance;

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores);
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});
beforeEach(async () => {
  await resetDatabase(stores.db);
});

const ws = (owner: TestUser, path = '') => `${API}/workspaces/${owner.workspaceId}${path}`;
const role = async (inst2: Instance, t: TestUser, wsId: string) => {
  const res = await request(inst2.app)
    .get(`${API}/workspaces/${wsId}/members`)
    .set(bearer(t.accessToken));
  if (res.status !== 200) return res.status;
  return memberListResponseSchema.parse(res.body).members.find((m) => m.userId === t.userId)?.role;
};

async function team() {
  const owner = await createUser(inst);
  const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
  const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
  const viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
  return { owner, admin, agent, viewer };
}

describe('workspaces', () => {
  it('lists, creates (owner), reads, renames and changes the slug', async () => {
    const user = await createUser(inst);
    const created = await request(inst.app)
      .post(`${API}/workspaces`)
      .set(bearer(user.accessToken))
      .send({ name: 'Second Desk' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      role: 'owner',
      workspace: { name: 'Second Desk', slug: 'second-desk' },
    });
    const list = await request(inst.app).get(`${API}/workspaces`).set(bearer(user.accessToken));
    expect(workspaceListResponseSchema.parse(list.body).workspaces).toHaveLength(2);

    const patched = await request(inst.app)
      .patch(ws(user))
      .set(bearer(user.accessToken))
      .send({ name: 'Renamed', slug: 'renamed-desk' });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ name: 'Renamed', slug: 'renamed-desk' });
    expect((await request(inst.app).get(ws(user)).set(bearer(user.accessToken))).body.slug).toBe(
      'renamed-desk',
    );
  });

  it('derives unique slugs and rejects an explicit slug that is taken', async () => {
    const a = await createUser(inst, { workspaceName: 'Same Name' });
    const b = await createUser(inst, { workspaceName: 'Same Name' });
    const slugA = (await request(inst.app).get(ws(a)).set(bearer(a.accessToken))).body
      .slug as string;
    const slugB = (await request(inst.app).get(ws(b)).set(bearer(b.accessToken))).body
      .slug as string;
    expect(slugA).toBe('same-name');
    expect(slugB).toMatch(/^same-name-[0-9a-z]{5}$/);

    const taken = await request(inst.app)
      .patch(ws(b))
      .set(bearer(b.accessToken))
      .send({ slug: 'same-name' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.reason).toBe('SLUG_TAKEN');
    const createTaken = await request(inst.app)
      .post(`${API}/workspaces`)
      .set(bearer(b.accessToken))
      .send({ name: 'X', slug: 'same-name' });
    expect(createTaken.body.error.reason).toBe('SLUG_TAKEN');
    const bad = await request(inst.app)
      .patch(ws(b))
      .set(bearer(b.accessToken))
      .send({ slug: 'Bad Slug!' });
    expect(bad.status).toBe(400);
    expect((await request(inst.app).patch(ws(b)).set(bearer(b.accessToken)).send({})).status).toBe(
      400,
    );
  });

  it('switch remembers the last workspace', async () => {
    const user = await createUser(inst);
    const res = await request(inst.app).post(ws(user, '/switch')).set(bearer(user.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('owner');
    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(user.accessToken));
    expect(me.body.lastWorkspaceId).toBe(user.workspaceId);
  });

  it('deletes only with the typed slug and the owner password; then the workspace is gone (404)', async () => {
    const { owner, admin } = await team();
    const slug = (await request(inst.app).get(ws(owner)).set(bearer(owner.accessToken))).body
      .slug as string;
    const del = (t: TestUser, body: object) =>
      request(inst.app).delete(ws(owner)).set(bearer(t.accessToken)).send(body);

    expect((await del(admin, { confirmSlug: slug, password: PASSWORD })).status).toBe(403);
    const mismatch = await del(owner, { confirmSlug: 'nope', password: PASSWORD });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.reason).toBe('CONFIRMATION_MISMATCH');
    const wrongPw = await del(owner, { confirmSlug: slug, password: 'not the password' });
    expect(wrongPw.status).toBe(403);
    expect(wrongPw.body.error.reason).toBe('INVALID_CREDENTIALS');
    expect((await del(owner, { confirmSlug: slug, password: PASSWORD })).status).toBe(204);

    for (const t of [owner, admin]) {
      const res = await request(inst.app).get(ws(owner)).set(bearer(t.accessToken));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    const list = await request(inst.app).get(`${API}/workspaces`).set(bearer(owner.accessToken));
    expect(list.body.workspaces).toEqual([]);
  });
});

describe('members and roles', () => {
  it('lists members with roles', async () => {
    const { owner, viewer } = await team();
    const res = await request(inst.app).get(ws(owner, '/members')).set(bearer(viewer.accessToken));
    expect(res.status).toBe(200);
    const roles = memberListResponseSchema
      .parse(res.body)
      .members.map((m) => m.role)
      .sort();
    expect(roles).toEqual(['admin', 'agent', 'owner', 'viewer']);
  });

  it('admin can change roles below admin but cannot grant admin/owner or touch admins and owners', async () => {
    const { owner, admin, agent, viewer } = await team();
    const admin2 = await addMember(inst, owner, owner.workspaceId, 'admin');
    const change = (actor: TestUser, target: TestUser, r: string) =>
      request(inst.app)
        .patch(ws(owner, `/members/${target.userId}`))
        .set(bearer(actor.accessToken))
        .send({ role: r });

    expect((await change(admin, agent, 'viewer')).status).toBe(200);
    expect((await change(admin, viewer, 'agent')).status).toBe(200);
    for (const [target, r] of [
      [agent, 'admin'],
      [agent, 'owner'],
      [admin2, 'agent'],
      [owner, 'viewer'],
    ] as const) {
      const res = await change(admin, target, r);
      expect(res.status).toBe(403);
      expect(res.body.error.reason).toBe('ROLE_NOT_ALLOWED');
    }
    expect(await role(inst, owner, owner.workspaceId)).toBe('owner');
  });

  it('nobody can change their own role (no self-escalation, no self-demotion via this route)', async () => {
    const { owner, admin, agent } = await team();
    for (const [t, r] of [
      [agent, 'admin'],
      [admin, 'owner'],
      [owner, 'admin'],
    ] as const) {
      const res = await request(inst.app)
        .patch(ws(owner, `/members/${t.userId}`))
        .set(bearer(t.accessToken))
        .send({ role: r });
      expect(res.status).toBe(403);
    }
    expect(await role(inst, agent, owner.workspaceId)).toBe('agent');
  });

  it('agents and viewers cannot change roles or remove members (RBAC)', async () => {
    const { owner, agent, viewer } = await team();
    for (const actor of [agent, viewer]) {
      expect(
        (
          await request(inst.app)
            .patch(ws(owner, `/members/${viewer.userId}`))
            .set(bearer(actor.accessToken))
            .send({ role: 'agent' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(inst.app)
            .delete(ws(owner, `/members/${viewer.userId}`))
            .set(bearer(actor.accessToken))
        ).status,
      ).toBe(403);
    }
  });

  it('owner can promote to owner and demote owners while another owner remains; never the last', async () => {
    const { owner, admin } = await team();
    const change = (target: TestUser, r: string, actor = owner) =>
      request(inst.app)
        .patch(ws(owner, `/members/${target.userId}`))
        .set(bearer(actor.accessToken))
        .send({ role: r });
    expect((await change(admin, 'owner')).status).toBe(200);
    expect((await change(owner, 'admin', admin)).status).toBe(200);
    // `admin` is now the only owner; the old owner (now admin) cannot demote or remove them.
    expect((await change(admin, 'agent', owner)).status).toBe(403);
    const leave = await request(inst.app).post(ws(owner, '/leave')).set(bearer(admin.accessToken));
    expect(leave.status).toBe(409);
    expect(leave.body.error.reason).toBe('LAST_OWNER');
  });

  it('two owners demoting each other concurrently cannot leave the workspace ownerless', async () => {
    const owner = await createUser(inst);
    const owner2 = await addMember(inst, owner, owner.workspaceId, 'owner');
    const [a, b] = await Promise.all([
      request(inst.app)
        .patch(ws(owner, `/members/${owner2.userId}`))
        .set(bearer(owner.accessToken))
        .send({ role: 'admin' }),
      request(inst.app)
        .patch(ws(owner, `/members/${owner.userId}`))
        .set(bearer(owner2.accessToken))
        .send({ role: 'admin' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    const owners = await runAsSystem('test assertion', () =>
      sql<{
        n: number;
      }>`select count(*) as n from memberships where workspace_id = ${owner.workspaceId} and role = 'owner'`.execute(
        stores.db,
      ),
    );
    expect(Number(owners.rows[0]?.n)).toBe(1);
  });

  it('removal: admin removes agents/viewers only; owner removes anyone; self-removal uses leave', async () => {
    const { owner, admin, agent, viewer } = await team();
    const admin2 = await addMember(inst, owner, owner.workspaceId, 'admin');
    const remove = (actor: TestUser, target: TestUser) =>
      request(inst.app)
        .delete(ws(owner, `/members/${target.userId}`))
        .set(bearer(actor.accessToken));
    expect((await remove(admin, admin2)).status).toBe(403);
    expect((await remove(admin, owner)).status).toBe(403);
    expect((await remove(admin, viewer)).status).toBe(204);
    expect((await remove(owner, admin2)).status).toBe(204);
    expect((await remove(admin, admin)).status).toBe(400);
    expect((await remove(owner, viewer)).status).toBe(404); // already removed
    // The removed member loses access immediately on this instance.
    expect((await request(inst.app).get(ws(owner)).set(bearer(viewer.accessToken))).status).toBe(
      404,
    );
    expect(await role(inst, agent, owner.workspaceId)).toBe('agent');
  });

  it('members can leave; the last owner cannot', async () => {
    const { owner, agent } = await team();
    expect(
      (await request(inst.app).post(ws(owner, '/leave')).set(bearer(agent.accessToken))).status,
    ).toBe(204);
    expect((await request(inst.app).get(ws(owner)).set(bearer(agent.accessToken))).status).toBe(
      404,
    );
    const last = await request(inst.app).post(ws(owner, '/leave')).set(bearer(owner.accessToken));
    expect(last.status).toBe(409);
    expect(last.body.error.reason).toBe('LAST_OWNER');
  });

  it('transfers ownership with the password; the old owner becomes admin', async () => {
    const { owner, admin, agent } = await team();
    const transfer = (actor: TestUser, body: object) =>
      request(inst.app)
        .post(ws(owner, '/transfer-ownership'))
        .set(bearer(actor.accessToken))
        .send(body);
    expect((await transfer(admin, { userId: agent.userId, password: PASSWORD })).status).toBe(403);
    expect(
      (await transfer(owner, { userId: agent.userId, password: 'wrong password!!' })).status,
    ).toBe(403);
    expect((await transfer(owner, { userId: owner.userId, password: PASSWORD })).status).toBe(400);
    expect(
      (await transfer(owner, { userId: '01JDZ0000000000000000000ZZ', password: PASSWORD })).status,
    ).toBe(404);
    expect((await transfer(owner, { userId: agent.userId, password: PASSWORD })).status).toBe(204);
    expect(await role(inst, agent, owner.workspaceId)).toBe('owner');
    expect(await role(inst, owner, owner.workspaceId)).toBe('admin');
  });
});

describe('tenancy isolation', () => {
  it('a member of workspace B gets 404 on every A route, and so do malformed ids', async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    for (const path of ['', '/members', '/invites', '/api-keys', '/audit-logs']) {
      const res = await request(inst.app).get(ws(a, path)).set(bearer(b.accessToken));
      expect(res.status).toBe(404);
      expect(res.body.error.message).toBe('Resource not found');
    }
    const ghost = await request(inst.app)
      .get(`${API}/workspaces/01JDZ0000000000000000000ZZ`)
      .set(bearer(b.accessToken));
    expect(ghost.status).toBe(404);
    expect(
      (await request(inst.app).get(`${API}/workspaces/not-a-ulid`).set(bearer(b.accessToken)))
        .status,
    ).toBe(404);
    // Path swap: a valid member id of A addressed under B's workspace path.
    const swap = await request(inst.app)
      .patch(`${API}/workspaces/${b.workspaceId}/members/${a.userId}`)
      .set(bearer(b.accessToken))
      .send({ role: 'viewer' });
    expect(swap.status).toBe(404);
  });

  it('a demoted or removed member loses access on another instance within about a second', async () => {
    const other = startInstance(stores);
    try {
      const { owner, admin } = await team();
      // Warm the other instance's membership cache.
      expect(
        (await request(other.app).get(ws(owner, '/invites')).set(bearer(admin.accessToken))).status,
      ).toBe(200);
      const res = await request(inst.app)
        .patch(ws(owner, `/members/${admin.userId}`))
        .set(bearer(owner.accessToken))
        .send({ role: 'viewer' });
      expect(res.status).toBe(200);
      const elapsed = await eventually(async () => {
        const r = await request(other.app)
          .get(ws(owner, '/invites'))
          .set(bearer(admin.accessToken));
        return r.status === 403;
      });
      expect(elapsed).toBeLessThan(2_000);

      await request(inst.app)
        .delete(ws(owner, `/members/${admin.userId}`))
        .set(bearer(owner.accessToken));
      await eventually(async () => {
        const r = await request(other.app).get(ws(owner)).set(bearer(admin.accessToken));
        return r.status === 404;
      });
    } finally {
      await other.api.stop();
    }
  });

  it('a soft-deleted workspace returns 404 on another instance too', async () => {
    const other = startInstance(stores);
    try {
      const owner = await createUser(inst);
      expect((await request(other.app).get(ws(owner)).set(bearer(owner.accessToken))).status).toBe(
        200,
      );
      const slug = (await request(inst.app).get(ws(owner)).set(bearer(owner.accessToken))).body
        .slug as string;
      await request(inst.app)
        .delete(ws(owner))
        .set(bearer(owner.accessToken))
        .send({ confirmSlug: slug, password: PASSWORD });
      await eventually(
        async () =>
          (await request(other.app).get(ws(owner)).set(bearer(owner.accessToken))).status === 404,
      );
    } finally {
      await other.api.stop();
    }
  });

  it('records role changes and removals in the workspace audit log (audit.read)', async () => {
    const { owner, agent, viewer } = await team();
    await request(inst.app)
      .patch(ws(owner, `/members/${agent.userId}`))
      .set(bearer(owner.accessToken))
      .send({ role: 'viewer' });
    const res = await request(inst.app)
      .get(ws(owner, '/audit-logs?limit=3'))
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(3);
    expect(res.body.entries[0]).toMatchObject({
      action: 'member.role_changed',
      meta: { from: 'agent', to: 'viewer' },
    });
    const next = await request(inst.app)
      .get(ws(owner, `/audit-logs?limit=100&before=${res.body.nextBefore as string}`))
      .set(bearer(owner.accessToken));
    const ids = [...res.body.entries, ...next.body.entries].map((e: { id: string }) => e.id);
    expect(ids).toEqual([...ids].sort().reverse());
    expect(next.body.nextBefore).toBeNull();
    const filtered = await request(inst.app)
      .get(ws(owner, '/audit-logs?action=invite.created'))
      .set(bearer(owner.accessToken));
    expect(filtered.body.entries.map((e: { action: string }) => e.action)).toEqual([
      'invite.created',
      'invite.created',
      'invite.created',
    ]);
    expect(
      (await request(inst.app).get(ws(owner, '/audit-logs')).set(bearer(viewer.accessToken)))
        .status,
    ).toBe(403);
  });
});
