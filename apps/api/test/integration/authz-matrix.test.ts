/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import {
  API_KEY_SCOPES,
  CONTRACTS,
  hasPermission,
  ROLES,
  type ApiContract,
  type Role,
} from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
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

/**
 * Table-driven authorisation matrix generated from CONTRACTS x ROLE_PERMISSIONS (PLAN Phase 2):
 * every workspace-scoped route is called by every role, by a member of another workspace
 * (cross-tenant), by an API key of the workspace and by an API key of another workspace.
 *
 * Probe requests carry an invalid body or a malformed secondary id. Validation runs after
 * authorisation, so an authorised caller gets 400 (or 2xx/409 for routes without input) and
 * nothing is mutated, while an unauthorised one gets 403 (role/scope) or 404 (non-member).
 */
const tenantContracts = (Object.values(CONTRACTS) as ApiContract[]).filter((c) =>
  c.path.includes(':workspaceId'),
);
const leave = CONTRACTS.leaveWorkspace;

let stores: Stores;
let inst: Instance;
let owner: TestUser;
let outsider: TestUser;
const members: Partial<Record<Role, TestUser>> = {};
let ownKey = '';
let foreignKey = '';

function probe(c: ApiContract, wsId: string, token: string) {
  const path = c.path
    .replace(':workspaceId', wsId)
    .replace(/:(userId|inviteId|keyId)/, 'not-a-ulid')
    .replace(API, '');
  const r = request(inst.app)[c.method](`${API}${path}`).set(bearer(token));
  return c.body ? r.send({}) : r;
}

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores);
  await resetDatabase(stores.db);
  owner = await createUser(inst);
  members.owner = owner;
  for (const role of ['admin', 'agent', 'viewer'] as const) {
    members[role] = await addMember(inst, owner, owner.workspaceId, role);
  }
  outsider = await createUser(inst);
  const mk = async (t: TestUser) => {
    const res = await request(inst.app)
      .post(`${API}/workspaces/${t.workspaceId}/api-keys`)
      .set(bearer(t.accessToken))
      .send({ name: 'all scopes', scopes: [...API_KEY_SCOPES] });
    return (res.body as { secret: string }).secret;
  };
  ownKey = await mk(owner);
  foreignKey = await mk(outsider);
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('authorisation matrix', () => {
  it('covers every workspace-scoped contract', () => {
    expect(tenantContracts.length).toBeGreaterThanOrEqual(16);
    for (const c of tenantContracts) expect(c.permission).toBeDefined();
  });

  const rows = tenantContracts
    .filter((c) => c !== leave)
    .flatMap((c) => ROLES.map((role) => ({ c, role })));

  it.each(rows)('$c.operationId as $role', async ({ c, role }) => {
    const actor = members[role];
    if (!actor || !c.permission) throw new Error('fixture');
    const res = await probe(c, owner.workspaceId, actor.accessToken);
    if (hasPermission(role, c.permission)) {
      expect([401, 403, 404]).not.toContain(res.status);
    } else {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it.each(tenantContracts.filter((c) => c !== leave))(
    '$operationId by a member of another workspace is 404 (XT)',
    async (c) => {
      const res = await probe(c, owner.workspaceId, outsider.accessToken);
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Resource not found' });
    },
  );

  it.each(tenantContracts.filter((c) => c !== leave))(
    '$operationId with API keys (own workspace: scope rules; other workspace: 404)',
    async (c) => {
      const own = await probe(c, owner.workspaceId, ownKey);
      if (c.auth !== 'bearerOrApiKey') {
        expect(own.status).toBe(401);
      } else if ((API_KEY_SCOPES as readonly string[]).includes(c.permission ?? '')) {
        expect([401, 403, 404]).not.toContain(own.status);
      } else {
        expect(own.status).toBe(403);
      }
      const foreign = await probe(c, owner.workspaceId, foreignKey);
      expect(foreign.status).toBe(c.auth === 'bearerOrApiKey' ? 404 : 401);
    },
  );

  it('leaveWorkspace: outsider 404, members 204, last owner 409', async () => {
    expect((await probe(leave, owner.workspaceId, outsider.accessToken)).status).toBe(404);
    for (const role of ['viewer', 'agent', 'admin'] as const) {
      const t = members[role];
      if (!t) throw new Error('fixture');
      expect((await probe(leave, owner.workspaceId, t.accessToken)).status).toBe(204);
      expect((await probe(CONTRACTS.getWorkspace, owner.workspaceId, t.accessToken)).status).toBe(
        404,
      );
    }
    expect((await probe(leave, owner.workspaceId, owner.accessToken)).status).toBe(409);
  });

  it('every protected route rejects anonymous callers with 401', async () => {
    for (const c of Object.values(CONTRACTS) as ApiContract[]) {
      if (c.auth !== 'bearer' && c.auth !== 'bearerOrApiKey') continue;
      const path = c.path
        .replace(':workspaceId', owner.workspaceId)
        .replace(/:(userId|inviteId|keyId|sessionId)/, '01JDZ0000000000000000000ZZ');
      const res = await request(inst.app)[c.method](path);
      expect(res.status, c.operationId).toBe(401);
    }
  });
});
