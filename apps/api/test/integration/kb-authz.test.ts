/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import {
  API_KEY_SCOPES,
  hasPermission,
  KB_CONTRACTS,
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
  startInstance,
  startStores,
  stopStores,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { HashEmbeddings } from '../helpers/kb-harness.js';

/**
 * Authorisation matrix for every KB route (RBAC: Owner/Admin write, every role reads; XT:
 * members of another workspace get 404; API keys follow their scopes, bearer-only routes refuse
 * keys; anonymous callers get 401). Probes carry an invalid body or a malformed id: validation
 * runs after authorisation, so an authorised caller gets 400/415 (or 2xx for input-free routes)
 * and nothing is mutated, while an unauthorised one gets 403/404/401.
 */
const contracts = Object.values(KB_CONTRACTS) as ApiContract[];

let stores: Stores;
let inst: Instance;
let owner: TestUser;
let outsider: TestUser;
const members: Partial<Record<Role, TestUser>> = {};
let ownKey = '';
let foreignKey = '';

function probe(c: ApiContract, wsId: string, token?: string) {
  const path = c.path
    .replace(':workspaceId', wsId)
    .replace(/:(collectionId|documentId|version)/g, 'not-an-id')
    .replace(API, '');
  const r = request(inst.app)[c.method](`${API}${path}`);
  if (token) void r.set(bearer(token));
  return c.body ? r.send({}) : r;
}

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores, { kb: { embeddings: new HashEmbeddings() } });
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
}, 120_000);

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('KB authorisation matrix', () => {
  it('covers every KB route, each with kb.read or kb.write', () => {
    expect(contracts.length).toBe(21);
    for (const c of contracts) expect(['kb.read', 'kb.write']).toContain(c.permission);
  });

  it.each(contracts.flatMap((c) => ROLES.map((role) => ({ c, role }))))(
    '$c.operationId as $role',
    async ({ c, role }) => {
      const actor = members[role];
      if (!actor || !c.permission) throw new Error('fixture');
      const res = await probe(c, owner.workspaceId, actor.accessToken);
      if (hasPermission(role, c.permission)) {
        expect([401, 403, 404]).not.toContain(res.status);
      } else {
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }
    },
  );

  it.each(contracts)('$operationId by a member of another workspace is 404 (XT)', async (c) => {
    const res = await probe(c, owner.workspaceId, outsider.accessToken);
    expect(res.status).toBe(404);
  });

  it.each(contracts)('$operationId with API keys (own: scopes; foreign: 404)', async (c) => {
    const own = await probe(c, owner.workspaceId, ownKey);
    if (c.auth !== 'bearerOrApiKey') expect(own.status).toBe(401);
    else expect([401, 403, 404]).not.toContain(own.status);
    const foreign = await probe(c, owner.workspaceId, foreignKey);
    expect(foreign.status).toBe(c.auth === 'bearerOrApiKey' ? 404 : 401);
  });

  it('a key with only kb.read cannot write', async () => {
    const res = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
      .set(bearer(owner.accessToken))
      .send({ name: 'read only', scopes: ['kb.read'] });
    const key = (res.body as { secret: string }).secret;
    const write = await probe(KB_CONTRACTS.createKbArticle, owner.workspaceId, key);
    expect(write.status).toBe(403);
    const read = await probe(KB_CONTRACTS.listKbDocuments, owner.workspaceId, key);
    expect(read.status).toBe(200);
  });

  // The editor preview (c3f45bb) spelled out on its own, not just counted: owners and admins
  // reach validation (an empty body is 400), agents and viewers are refused, API keys of any
  // workspace are refused (member sessions only), other workspaces get 404, anonymous 401.
  it.each([
    { who: 'owner', expected: 400 },
    { who: 'admin', expected: 400 },
    { who: 'agent', expected: 403 },
    { who: 'viewer', expected: 403 },
    { who: 'own API key (all scopes)', expected: 401 },
    { who: 'foreign API key', expected: 401 },
    { who: 'member of another workspace', expected: 404 },
    { who: 'anonymous', expected: 401 },
  ])('previewKbMarkdown: $who gets $expected', async ({ who, expected }) => {
    const token =
      who === 'own API key (all scopes)'
        ? ownKey
        : who === 'foreign API key'
          ? foreignKey
          : who === 'member of another workspace'
            ? outsider.accessToken
            : who === 'anonymous'
              ? undefined
              : members[who as Role]?.accessToken;
    const res = await probe(KB_CONTRACTS.previewKbMarkdown, owner.workspaceId, token);
    expect(res.status).toBe(expected);
    if (expected === 400) expect(res.body.error.details[0].path).toBe('body.markdown');
  });

  it.each(contracts)('$operationId rejects anonymous callers with 401', async (c) => {
    expect((await probe(c, owner.workspaceId)).status).toBe(401);
  });
});
