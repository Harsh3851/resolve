/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { createApiKeyResponseSchema } from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addMember,
  API,
  bearer,
  createUser,
  eventually,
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

async function createKey(owner: TestUser, scopes: string[], name = 'Server key') {
  const res = await request(inst.app)
    .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
    .set(bearer(owner.accessToken))
    .send({ name, scopes });
  expect(res.status).toBe(201);
  return createApiKeyResponseSchema.parse(res.body);
}

describe('API keys', () => {
  it('shows the secret once; listings never contain it', async () => {
    const owner = await createUser(inst);
    const created = await createKey(owner, ['workspace.read', 'members.read']);
    expect(created.secret).toMatch(/^rs_sk_[A-Za-z0-9_-]{43}$/);
    expect(created.apiKey.prefix).toBe(created.secret.slice(0, 12));
    expect(created.apiKey.scopes).toEqual(['workspace.read', 'members.read']);
    const list = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/api-keys`)
      .set(bearer(owner.accessToken));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(created.secret);
    expect(list.body.apiKeys).toHaveLength(1);
  });

  it('authenticates scoped requests on API-key routes of its own workspace only', async () => {
    const owner = await createUser(inst);
    const other = await createUser(inst);
    const { secret } = await createKey(owner, ['workspace.read']);
    const ws = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}`)
      .set(bearer(secret));
    expect(ws.status).toBe(200);
    expect(ws.body.id).toBe(owner.workspaceId);
    const scope = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/members`)
      .set(bearer(secret));
    expect(scope.status).toBe(403);
    expect(scope.body.error.reason).toBe('SCOPE_MISSING');
    // Another workspace: indistinguishable from a missing one.
    expect(
      (await request(inst.app).get(`${API}/workspaces/${other.workspaceId}`).set(bearer(secret)))
        .status,
    ).toBe(404);
    // User-only routes refuse keys.
    for (const path of ['/auth/me', '/workspaces', `/workspaces/${owner.workspaceId}/api-keys`]) {
      expect((await request(inst.app).get(`${API}${path}`).set(bearer(secret))).status).toBe(401);
    }
  });

  it('rejects unknown, malformed and revoked keys; revocation applies on every instance', async () => {
    const other = startInstance(stores);
    try {
      const owner = await createUser(inst);
      const created = await createKey(owner, ['workspace.read']);
      const get = (i: Instance, key: string) =>
        request(i.app).get(`${API}/workspaces/${owner.workspaceId}`).set(bearer(key));
      expect((await get(inst, `rs_sk_${'A'.repeat(43)}`)).status).toBe(401);
      expect((await get(inst, 'rs_sk_short')).status).toBe(401);
      expect((await get(other, created.secret)).status).toBe(200); // warms the other cache
      const revoke = await request(inst.app)
        .delete(`${API}/workspaces/${owner.workspaceId}/api-keys/${created.apiKey.id}`)
        .set(bearer(owner.accessToken));
      expect(revoke.status).toBe(204);
      expect((await get(inst, created.secret)).status).toBe(401);
      await eventually(async () => (await get(other, created.secret)).status === 401);
      const list = await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}/api-keys`)
        .set(bearer(owner.accessToken));
      expect(list.body.apiKeys[0].revokedAt).not.toBeNull();
    } finally {
      await other.api.stop();
    }
  });

  it('only owners and admins manage keys; scopes are restricted to grantable permissions', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
    const create = (t: TestUser, scopes: unknown) =>
      request(inst.app)
        .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
        .set(bearer(t.accessToken))
        .send({ name: 'k', scopes });
    expect((await create(agent, ['workspace.read'])).status).toBe(403);
    expect((await create(admin, ['workspace.read'])).status).toBe(201);
    for (const scopes of [
      ['members.invite'],
      ['apiKeys.manage'],
      [],
      ['workspace.read', 'workspace.read'],
    ]) {
      expect((await create(owner, scopes)).status).toBe(400);
    }
  });

  it('cross-tenant: B cannot revoke A keys, even under its own workspace path (XT)', async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const key = await createKey(a, ['workspace.read']);
    expect(
      (
        await request(inst.app)
          .delete(`${API}/workspaces/${a.workspaceId}/api-keys/${key.apiKey.id}`)
          .set(bearer(b.accessToken))
      ).status,
    ).toBe(404);
    expect(
      (
        await request(inst.app)
          .delete(`${API}/workspaces/${b.workspaceId}/api-keys/${key.apiKey.id}`)
          .set(bearer(b.accessToken))
      ).status,
    ).toBe(404);
    expect(
      (await request(inst.app).get(`${API}/workspaces/${a.workspaceId}`).set(bearer(key.secret)))
        .status,
    ).toBe(200);
  });

  it('keys of a deleted workspace stop working', async () => {
    const owner = await createUser(inst);
    const key = await createKey(owner, ['workspace.read']);
    const slug = (
      await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}`)
        .set(bearer(owner.accessToken))
    ).body.slug as string;
    await request(inst.app)
      .delete(`${API}/workspaces/${owner.workspaceId}`)
      .set(bearer(owner.accessToken))
      .send({ confirmSlug: slug, password: 'correct horse battery staple' });
    expect(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}`)
          .set(bearer(key.secret))
      ).status,
    ).toBe(401);
  });
});
