import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '../../src/infra/security/tokens.js';
import { currentScope, TenantScopeError } from '../../src/infra/tenancy/context.js';
import { resolveThenEnterTenant } from '../../src/infra/tenancy/system-lookup.js';
import {
  API,
  bearer,
  createUser,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';

/** Phase 0 final check F3: the callback of resolveThenEnterTenant runs in the TENANT scope. */
let stores: Stores;
let inst: Instance;
let a: TestUser;
let b: TestUser;
let keyA = '';

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores);
  await resetDatabase(stores.db);
  a = await createUser(inst, { workspaceName: 'Tenant A' });
  b = await createUser(inst, { workspaceName: 'Tenant B' });
  for (const t of [a, b]) {
    const res = await request(inst.app)
      .post(`${API}/workspaces/${t.workspaceId}/api-keys`)
      .set(bearer(t.accessToken))
      .send({ name: 'k', scopes: ['workspace.read'] });
    if (t === a) keyA = (res.body as { secret: string }).secret;
  }
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

const byKey = { by: 'apiKeyHash' as const, reason: 'test: resolve api key' };

describe('resolveThenEnterTenant against the real schema', () => {
  it('resolves the workspace and runs the callback in that tenant scope', async () => {
    const rows = await resolveThenEnterTenant(
      stores.db,
      { ...byKey, value: sha256(keyA) },
      (ws) => {
        expect(currentScope()).toMatchObject({ kind: 'tenant', workspaceId: a.workspaceId });
        return stores.db
          .selectFrom('api_keys')
          .selectAll()
          .where('api_keys.workspace_id', '=', ws)
          .execute();
      },
    );
    expect(rows?.map((r) => r.workspace_id)).toEqual([a.workspaceId]);
  });

  it('a callback cannot read other tenants: unscoped and foreign-scoped reads throw', async () => {
    await expect(
      resolveThenEnterTenant(stores.db, { ...byKey, value: sha256(keyA) }, () =>
        stores.db.selectFrom('api_keys').selectAll().execute(),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
    await expect(
      resolveThenEnterTenant(stores.db, { ...byKey, value: sha256(keyA) }, () =>
        stores.db
          .selectFrom('memberships')
          .selectAll()
          .where('memberships.workspace_id', '=', b.workspaceId)
          .execute(),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
  });

  it('returns undefined for unknown values and soft-deleted slugs; resolves live slugs', async () => {
    expect(
      await resolveThenEnterTenant(stores.db, { ...byKey, value: sha256('nope') }, () => 1),
    ).toBeUndefined();
    const slug = (
      await request(inst.app).get(`${API}/workspaces/${b.workspaceId}`).set(bearer(b.accessToken))
    ).body as { slug: string };
    const found = await resolveThenEnterTenant(
      stores.db,
      { by: 'workspaceSlug', value: slug.slug, reason: 'test: slug' },
      (ws) => ws,
    );
    expect(found).toBe(b.workspaceId);
    await request(inst.app)
      .delete(`${API}/workspaces/${b.workspaceId}`)
      .set(bearer(b.accessToken))
      .send({ confirmSlug: slug.slug, password: 'correct horse battery staple' });
    expect(
      await resolveThenEnterTenant(
        stores.db,
        { by: 'workspaceSlug', value: slug.slug, reason: 'test: slug' },
        (ws) => ws,
      ),
    ).toBeUndefined();
  });
});
