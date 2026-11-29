/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import {
  API_KEY_SCOPES,
  CONTRACTS,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLES,
  type ApiContract,
  type Permission,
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
  uniqueEmail,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';

/**
 * Authorisation matrix (PLAN Phase 2; review M8).
 *
 * The oracle is INDEPENDENT of the code under test: EXPECTED is a literal transcription of the
 * permission table in docs/ARCHITECTURE.md section 6, and the first test asserts that
 * ROLE_PERMISSIONS equals it. Every workspace-scoped contract is then called by every role, by
 * a member of another workspace, and with API keys.
 *
 * Probes carry an invalid body (`{}`) or a malformed secondary id. Validation runs after
 * authorisation, so an allowed caller gets exactly 400 (input routes) or 200 (read routes, whose
 * body must also match the contract schema), never a 5xx; a denied caller gets exactly 403
 * (role/scope) or 404 (non-member). A second pass sends VALID secondary ids that belong to
 * another workspace, which must be 404.
 */
const ALL: readonly Role[] = ['owner', 'admin', 'agent', 'viewer'];
const ADMINS: readonly Role[] = ['owner', 'admin'];
const AGENTS: readonly Role[] = ['owner', 'admin', 'agent'];
const EXPECTED: Readonly<Record<Permission, readonly Role[]>> = {
  'workspace.read': ALL,
  'workspace.update': ADMINS,
  'workspace.delete': ['owner'],
  'billing.manage': ['owner'],
  'members.read': ALL,
  'members.invite': ADMINS,
  'members.updateRole': ADMINS,
  'members.remove': ADMINS,
  'apiKeys.manage': ADMINS,
  'channels.manage': ADMINS,
  'sla.manage': ADMINS,
  'tickets.read': ALL,
  'tickets.update': AGENTS,
  'tickets.assign': AGENTS,
  'tickets.delete': ADMINS,
  'messages.reply': AGENTS,
  'drafts.read': ALL,
  'drafts.approve': AGENTS,
  'agentActions.approve': AGENTS,
  'kb.read': ALL,
  'kb.write': ADMINS,
  'ai.configure': ADMINS,
  'tools.configure': ADMINS,
  'webhooks.manage': ADMINS,
  'analytics.read': ALL,
  'audit.read': ADMINS,
};
const allowed = (role: Role, p: Permission) => EXPECTED[p].includes(role);

/** Phase 2 workspace routes (other phases' contracts carry their own matrices). */
const PHASE2 = new Set([
  'getWorkspace',
  'updateWorkspace',
  'deleteWorkspace',
  'switchWorkspace',
  'transferOwnership',
  'leaveWorkspace',
  'listMembers',
  'updateMemberRole',
  'removeMember',
  'listInvites',
  'createInvite',
  'revokeInvite',
  'listApiKeys',
  'createApiKey',
  'revokeApiKey',
  'listAuditLogs',
]);
const tenantContracts = (Object.values(CONTRACTS) as ApiContract[]).filter(
  (c) => c.path.includes(':workspaceId') && PHASE2.has(c.operationId),
);
const leave = CONTRACTS.leaveWorkspace;
const SECONDARY = /:(userId|inviteId|keyId)/;
const hasInput = (c: ApiContract) => c.body !== undefined || SECONDARY.test(c.path);
/** Status an AUTHORISED probe must get. */
const allowedStatus = (c: ApiContract) => (hasInput(c) ? 400 : 200);

let stores: Stores;
let inst: Instance;
let owner: TestUser;
let outsider: TestUser;
const members: Partial<Record<Role, TestUser>> = {};
let ownKey = '';
let foreignKey = '';
const foreignIds: Record<string, string> = {};

function probe(
  c: ApiContract,
  wsId: string,
  token: string,
  secondary = 'not-a-ulid',
  body?: object,
) {
  const path = c.path.replace(':workspaceId', wsId).replace(SECONDARY, secondary);
  const r = request(inst.app)[c.method](path).set(bearer(token));
  return c.body ? r.send(body ?? {}) : r;
}

function expectSuccessBody(c: ApiContract, status: number, body: unknown) {
  const schema = c.responses[status];
  if (schema) expect(schema.safeParse(body).success, `${c.operationId} response schema`).toBe(true);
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
    return res.body as { secret: string; apiKey: { id: string } };
  };
  ownKey = (await mk(owner)).secret;
  const foreign = await mk(outsider);
  foreignKey = foreign.secret;
  const inv = await request(inst.app)
    .post(`${API}/workspaces/${outsider.workspaceId}/invites`)
    .set(bearer(outsider.accessToken))
    .send({ email: uniqueEmail('foreign'), role: 'viewer' });
  foreignIds['userId'] = outsider.userId;
  foreignIds['inviteId'] = (inv.body as { id: string }).id;
  foreignIds['keyId'] = foreign.apiKey.id;
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('authorisation matrix', () => {
  it('ROLE_PERMISSIONS equals the independent table from ARCHITECTURE 6', () => {
    for (const role of ROLES) {
      const expected = PERMISSIONS.filter((p) => allowed(role, p)).sort();
      expect([...ROLE_PERMISSIONS[role]].sort(), role).toEqual(expected);
    }
    expect(tenantContracts).toHaveLength(PHASE2.size);
    for (const c of tenantContracts) expect(c.permission).toBeDefined();
  });

  const rows = tenantContracts
    .filter((c) => c !== leave)
    .flatMap((c) => ROLES.map((role) => ({ c, role })));

  it.each(rows)('$c.operationId as $role', async ({ c, role }) => {
    const actor = members[role];
    if (!actor || !c.permission) throw new Error('fixture');
    const res = await probe(c, owner.workspaceId, actor.accessToken);
    expect(res.status).toBeLessThan(500);
    if (allowed(role, c.permission)) {
      expect(res.status).toBe(allowedStatus(c));
      expectSuccessBody(c, res.status, res.body);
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

  it.each(tenantContracts.filter((c) => SECONDARY.test(c.path)))(
    '$operationId with a valid secondary id from another workspace is 404 (XT)',
    async (c) => {
      const name = SECONDARY.exec(c.path)?.[1] ?? '';
      const res = await probe(c, owner.workspaceId, owner.accessToken, foreignIds[name], {
        role: 'viewer',
      });
      expect(res.status).toBe(404);
    },
  );

  it.each(tenantContracts.filter((c) => c !== leave))(
    '$operationId with API keys (own workspace: scope rules; other workspace: 404)',
    async (c) => {
      const own = await probe(c, owner.workspaceId, ownKey);
      expect(own.status).toBeLessThan(500);
      if (c.auth !== 'bearerOrApiKey') {
        expect(own.status).toBe(401);
      } else if ((API_KEY_SCOPES as readonly string[]).includes(c.permission ?? '')) {
        expect(own.status).toBe(allowedStatus(c));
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

  it('every protected Phase 2 route rejects anonymous callers with 401', async () => {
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
