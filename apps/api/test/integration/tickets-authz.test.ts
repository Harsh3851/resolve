/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import {
  API_KEY_SCOPES,
  hasPermission,
  ROLES,
  CONTRACTS,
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
import {
  createChannel,
  createTicket,
  settleJobs,
  startTicketingInstance,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/**
 * Phase 3 authorisation matrix: every workspace-scoped ticketing route x every role, a member
 * of another workspace (404), valid ids that belong to another workspace (404, IDOR), and API
 * keys. Probes carry an invalid body or malformed secondary ids, so allowed callers get exactly
 * 400 (input routes) or 200 (reads) and nothing is mutated; denied callers get exactly 403.
 * The event stream is probed with an invalid Last-Event-ID (400 once authorised).
 */
const PHASE3_TAGS = new Set(['tickets', 'sla', 'channels', 'realtime', 'inbound']);
const contracts = (Object.values(CONTRACTS) as ApiContract[]).filter(
  (c) => c.path.includes(':workspaceId') && PHASE3_TAGS.has(c.tag),
);
const SECONDARY = /:(ticketId|messageId|attachmentId|channelId|priority|viewId|quarantineId)/g;
const hasInput = (c: ApiContract) =>
  c.body !== undefined ||
  /:(ticketId|messageId|attachmentId|channelId|priority|viewId|quarantineId)/.test(c.path) ||
  c.stream !== undefined;

let stores: Stores;
let inst: TicketingInstance;
let owner: TestUser;
let outsider: TestUser;
const members: Partial<Record<Role, TestUser>> = {};
let ownKey = '';
let foreignKey = '';
// attachmentId: a well-formed id (the real cross-tenant file case is in attachments.test.ts).
const foreign = {
  ticketId: '',
  messageId: '',
  channelId: '',
  attachmentId: '0123456789abcdef01234567',
};
let ownTicketId = '';

function probe(c: ApiContract, token: string, ids?: Record<string, string>, body?: object) {
  const path = c.path
    .replace(':workspaceId', owner.workspaceId)
    .replace(
      SECONDARY,
      (_m, name: string) => ids?.[name] ?? (name === 'priority' ? 'asap' : 'not-an-id'),
    );
  let r = request(inst.app)[c.method](path).set(bearer(token));
  if (c.stream) r = r.set('Last-Event-ID', 'invalid');
  return c.body ? r.send(body ?? {}) : r;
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
  const key = async (t: TestUser) =>
    (
      (
        await request(inst.app)
          .post(`${API}/workspaces/${t.workspaceId}/api-keys`)
          .set(bearer(t.accessToken))
          .send({ name: 'all', scopes: [...API_KEY_SCOPES] })
      ).body as { secret: string }
    ).secret;
  ownKey = await key(owner);
  foreignKey = await key(outsider);
  ownTicketId = (await createTicket(inst, owner)).id;
  const ft = await createTicket(inst, outsider, { subject: 'foreign secret' });
  foreign.ticketId = ft.id;
  const reply = await request(inst.app)
    .post(`${API}/workspaces/${outsider.workspaceId}/tickets/${ft.id}/replies`)
    .set(bearer(outsider.accessToken))
    .send({ text: 'foreign reply' });
  foreign.messageId = (reply.body as { message: { id: string } }).message.id;
  foreign.channelId = (await createChannel(inst, outsider, { webhookProvider: 'sendgrid' })).id;
  await settleJobs(inst);
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('Phase 3 authorisation matrix', () => {
  it('covers every workspace-scoped ticketing contract', () => {
    // 27 Phase 3 routes + per-ticket delete, bulk delete, trash list, restore and purge, and the
    // attachment download (T4).
    expect(contracts.length).toBe(33);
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
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Resource not found' });
  });

  const VALID_BODIES: Record<string, object> = {
    updateTicket: { status: 'open' },
    replyToTicket: { text: 'x' },
    addTicketNote: { text: 'x' },
    assignTicket: { assigneeId: null },
    mergeTickets: { sourceTicketIds: ['000000000000000000000001'] },
    purgeTicket: { confirmNumber: 1 },
  };
  it.each(contracts.filter((c) => /:(ticketId|channelId)/.test(c.path)))(
    '$operationId with a valid id from another workspace is 404 (IDOR)',
    async (c) => {
      const res = await probe(c, owner.accessToken, foreign, VALID_BODIES[c.operationId]);
      expect(res.status, res.text).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('foreign');
    },
  );

  it('merge and bulk with foreign ticket ids never touch the other workspace', async () => {
    const merge = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ownTicketId}/merge`)
      .set(bearer(owner.accessToken))
      .send({ sourceTicketIds: [foreign.ticketId] });
    expect(merge.status).toBe(404);
    const bulk = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/bulk`)
      .set(bearer(owner.accessToken))
      .send({ ticketIds: [foreign.ticketId], action: { type: 'status', status: 'closed' } });
    expect(bulk.body.results).toEqual([
      { id: foreign.ticketId, outcome: 'not_found', ticket: null },
    ]);
    const theirs = await request(inst.app)
      .get(`${API}/workspaces/${outsider.workspaceId}/tickets/${foreign.ticketId}`)
      .set(bearer(outsider.accessToken));
    expect(theirs.body.ticket).toMatchObject({ status: 'pending', mergedIntoId: null });
  });

  it.each(contracts)(
    '$operationId with API keys (own: scope rules; other workspace: 404)',
    async (c) => {
      const own = await probe(c, ownKey);
      if (c.auth !== 'bearerOrApiKey') {
        expect(own.status).toBe(401);
      } else if ((API_KEY_SCOPES as readonly string[]).includes(c.permission ?? '')) {
        expect(own.status).toBe(hasInput(c) ? 400 : 200);
      } else {
        expect(own.status).toBe(403);
      }
      const other = await probe(c, foreignKey);
      expect(other.status).toBe(c.auth === 'bearerOrApiKey' ? 404 : 401);
    },
  );

  it('the inbound webhook is public but authenticated by its route key', async () => {
    const res = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${'x'.repeat(43)}`)
      .send({});
    expect(res.status).toBe(401);
  });
});
