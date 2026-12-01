/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { AI_CONTRACTS, hasPermission, ROLES, type ApiContract, type Role } from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runInTenant, TenantScopeError, toWorkspaceId } from '../../src/infra/tenancy/context.js';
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
import {
  draftJson,
  enableAi,
  isDraft,
  resetAiTables,
  result,
  settleAi,
  startAiInstance,
  triageJson,
  type AiInstance,
} from '../helpers/ai-harness.js';
import { createTicket } from '../helpers/ticketing.js';

/**
 * Phase 5 permission matrix (every AI route x every role, generated from ROLE_PERMISSIONS):
 * viewers read, agents approve drafts and actions, owners and admins configure AI and tools.
 * Non-members get 404, API keys cannot use AI routes. Cross-tenant isolation of drafts, actions,
 * settings, the call log and the response cache, plus the runtime tenancy guard underneath.
 */
let stores: Stores;
let inst: AiInstance;
let owner: TestUser;
let outsider: TestUser;
const members: Partial<Record<Role, TestUser>> = {};
let ticketId = '';
let draftId = '';
let actionId = '';
const MISSING = 'ffffffffffffffffffffffff';

const contracts = Object.values(AI_CONTRACTS) as ApiContract[];

/** Narrows a value the test has just asserted to exist. */
function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a value');
  return v;
}

/** Probe that never mutates: invalid bodies (400) or unknown secondary ids (404) once allowed. */
function probe(c: ApiContract, token: string, workspaceId = owner.workspaceId) {
  const path = c.path
    .replace(':workspaceId', workspaceId)
    .replace(':ticketId', c.method === 'get' ? ticketId : MISSING)
    .replace(':draftId', MISSING)
    .replace(':actionId', MISSING)
    .replace(':documentId', MISSING);
  const r = request(inst.app)[c.method](path).set(bearer(token));
  if (!c.body) return r;
  // Approve bodies are all-optional: send them valid so an allowed caller reaches the 404.
  const approve = c.operationId === 'approveAiDraft' || c.operationId === 'approveAgentAction';
  return r.send(approve ? {} : { invalid: true, providers: 'nope', reason: '' });
}

beforeAll(async () => {
  stores = await startStores();
  inst = startAiInstance(stores);
  await resetDatabase(stores.db);
  await resetAiTables(stores);
  owner = await createUser(inst);
  members.owner = owner;
  for (const role of ['admin', 'agent', 'viewer'] as const) {
    members[role] = await addMember(inst, owner, owner.workspaceId, role);
  }
  outsider = await createUser(inst);
  await enableAi(inst, owner, { toolsEnabled: true });
  inst.groq.fallback = (req) =>
    result(
      isDraft(req)
        ? draftJson({
            reply: 'Thanks, a teammate will follow up.',
            needsHuman: true,
            toolCalls: [{ tool: 'tagTicket', args: { tags: ['billing'] }, rationale: 'topic' }],
          })
        : triageJson(),
    );
  const t = await createTicket(inst, owner, { subject: 'Matrix ticket' });
  ticketId = t.id;
  await settleAi(inst);
  const ai = await request(inst.app)
    .get(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/ai`)
    .set(bearer(owner.accessToken));
  draftId = ai.body.drafts[0].id;
  actionId = ai.body.actions[0].id;
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('permission matrix', () => {
  for (const c of contracts) {
    for (const role of ROLES) {
      const allowed = hasPermission(role, c.permission ?? 'workspace.read');
      it(`${c.operationId} as ${role}: ${allowed ? 'allowed' : 'forbidden'}`, async () => {
        const res = await probe(c, must(members[role]).accessToken);
        if (allowed) {
          expect([200, 400, 404], `${c.operationId} ${role} ${res.text}`).toContain(res.status);
        } else {
          expect(res.status, `${c.operationId} ${role} ${res.text}`).toBe(403);
        }
      });
    }
    it(`${c.operationId} for a non-member: 404`, async () => {
      const res = await probe(c, outsider.accessToken);
      expect(res.status).toBe(404);
    });
  }

  it('API keys cannot use AI routes (signed-in members only)', async () => {
    const key = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
      .set(bearer(owner.accessToken))
      .send({ name: 'integration', scopes: ['tickets.read', 'tickets.update'] });
    expect(key.status).toBe(201);
    const res = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/ai`)
      .set(bearer(key.body.secret as string));
    expect(res.status).toBe(401);
  });

  it('viewers read drafts but cannot approve or reject them', async () => {
    const viewer = must(members.viewer);
    const base = `${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/ai`;
    const read = await request(inst.app).get(base).set(bearer(viewer.accessToken));
    expect(read.status).toBe(200);
    expect(read.body.drafts[0].id).toBe(draftId);
    for (const path of [
      `${base}/drafts/${draftId}/approve`,
      `${base}/drafts/${draftId}/reject`,
      `${base}/actions/${actionId}/approve`,
      `${base}/actions/${actionId}/reject`,
    ]) {
      const res = await request(inst.app)
        .post(path)
        .set(bearer(viewer.accessToken))
        .send({ reason: 'no', text: 'x' });
      expect(res.status).toBe(403);
    }
  });
});

describe('cross-tenant isolation', () => {
  it("never exposes or acts on another workspace's drafts, actions, settings or log", async () => {
    const other = await createUser(inst);
    const own = `${API}/workspaces/${other.workspaceId}`;
    // A's ticket under B's workspace path: not found.
    const ai = await request(inst.app)
      .get(`${own}/tickets/${ticketId}/ai`)
      .set(bearer(other.accessToken));
    expect(ai.status).toBe(404);
    for (const path of [
      `${own}/tickets/${ticketId}/ai/drafts/${draftId}/approve`,
      `${own}/tickets/${ticketId}/ai/actions/${actionId}/approve`,
    ]) {
      const res = await request(inst.app).post(path).set(bearer(other.accessToken)).send({});
      expect(res.status).toBe(404);
    }
    // Settings are per workspace: A enabled AI, B did not.
    const settings = await request(inst.app)
      .get(`${own}/ai/settings`)
      .set(bearer(other.accessToken));
    expect(settings.body.enabled).toBe(false);
    // B's call log is empty although A has entries.
    const calls = await request(inst.app).get(`${own}/ai/calls`).set(bearer(other.accessToken));
    expect(calls.body.calls).toEqual([]);
    // A's draft and action are untouched.
    const mine = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/ai`)
      .set(bearer(owner.accessToken));
    expect(mine.body.drafts[0].status).toBe('proposed');
    expect(mine.body.actions[0].status).toBe('proposed');
  });

  it('keys the response cache by workspace: the same prompt in B calls the provider', async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    await enableAi(inst, a, { draftsEnabled: false });
    await enableAi(inst, b, { draftsEnabled: false });
    const same = { subject: 'Identical question', text: 'Exactly the same words in both tenants.' };
    inst.groq.reset();
    await createTicket(inst, a, same);
    await settleAi(inst);
    await createTicket(inst, b, same);
    await settleAi(inst);
    expect(inst.groq.calls('triage')).toBe(2);
  });

  it('the tenancy guard rejects AI repository access from another workspace scope', async () => {
    const other = await createUser(inst);
    const repo = inst.api.ai.repo;
    await expect(
      runInTenant({ workspaceId: toWorkspaceId(other.workspaceId) }, () =>
        repo.findDraft(toWorkspaceId(owner.workspaceId), ticketId, draftId),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
    await expect(
      runInTenant({ workspaceId: toWorkspaceId(other.workspaceId) }, () =>
        inst.api.ai.settings.effective(toWorkspaceId(owner.workspaceId)),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
  });
});
