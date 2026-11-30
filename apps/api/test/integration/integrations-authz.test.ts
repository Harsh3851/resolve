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
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { startTicketingInstance, type TicketingInstance } from '../helpers/ticketing.js';

/**
 * Phase 6 authorisation matrix: every workspace-scoped webhook and analytics route x every role,
 * a member of another workspace (404) and API keys. Probes carry an invalid body, query or
 * secondary id, so allowed callers get exactly 400 (input routes) or 200 (reads) and nothing is
 * mutated; denied callers get exactly 403.
 */
const contracts = (Object.values(CONTRACTS) as ApiContract[]).filter(
  (c) => c.path.includes(':workspaceId') && (c.tag === 'webhooks' || c.tag === 'analytics'),
);
const hasInput = (c: ApiContract) =>
  c.body !== undefined || c.query !== undefined || /:(endpointId|deliveryId)/.test(c.path);

let stores: Stores;
let inst: TicketingInstance;
let owner: TestUser;
let outsider: TestUser;
const members: Partial<Record<Role, TestUser>> = {};
let ownKey = '';

function probe(c: ApiContract, token: string, workspaceId = owner.workspaceId) {
  const path = c.path
    .replace(':workspaceId', workspaceId)
    .replace(/:(endpointId|deliveryId)/g, 'not-an-id');
  const r = request(inst.app)[c.method](path).set(bearer(token));
  return c.body ? r.send({}) : r;
}

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores);
  await resetDatabase(stores.db);
  owner = await createUser(inst);
  members.owner = owner;
  for (const role of ['admin', 'agent', 'viewer'] as const) {
    members[role] = await addMember(inst, owner, owner.workspaceId, role);
  }
  outsider = await createUser(inst);
  ownKey = (
    (
      await request(inst.app)
        .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
        .set(bearer(owner.accessToken))
        .send({ name: 'all', scopes: [...API_KEY_SCOPES] })
    ).body as { secret: string }
  ).secret;
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('Phase 6 authorisation matrix', () => {
  it('covers every workspace-scoped webhook and analytics contract', () => {
    expect(contracts.length).toBe(16);
    for (const c of contracts) expect(c.permission).toBeDefined();
  });

  const rows = contracts.flatMap((c) => ROLES.map((role) => ({ c, role })));
  it.each(rows)('$c.operationId as $role', async ({ c, role }) => {
    const actor = members[role];
    if (!actor || !c.permission) throw new Error('fixture');
    const res = await probe(c, actor.accessToken);
    if (hasPermission(role, c.permission)) {
      expect(res.status, res.text).toBe(hasInput(c) ? 400 : 200);
    } else {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it.each(contracts)('$operationId by a member of another workspace is 404 (XT)', async (c) => {
    const res = await probe(c, outsider.accessToken);
    expect(res.status).toBe(404);
  });

  it.each(contracts)('$operationId with an API key (scope rules)', async (c) => {
    const res = await probe(c, ownKey);
    if (c.auth !== 'bearerOrApiKey') {
      expect([401, 403]).toContain(res.status);
    } else {
      expect(res.status, res.text).toBe(hasInput(c) ? 400 : 200);
    }
  });
});
