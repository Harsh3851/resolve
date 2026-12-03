/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import type { Server } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ticketTrashResponseSchema, trashedTicketSchema, type Ticket } from '@resolve/shared';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RetentionSweeper } from '../../src/infra/retention/sweeper.js';
import { storageUsageModel } from '../../src/infra/storage/storage-quota.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import { computeDay } from '../../src/modules/analytics/rollup.js';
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
import { silentLogger } from '../helpers/test-app.js';
import {
  createChannel,
  createTicket,
  listen,
  openSse,
  settleJobs,
  startTicketingInstance,
  ticketMails,
  type CreatedChannel,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/*
 * Per-ticket delete with a trash (T4 task 2): owner/admin only, the ticket leaves every normal
 * view at once, restore within 30 days, purge (manual with a typed number, or the retention
 * sweep) removes the ticket and everything tied to it, tenancy and authorisation hold, inbound
 * mail threading to a deleted ticket opens a new one, and a deleted ticket emits `ticket.deleted`.
 */

const DAY = 86_400_000;
const MIB = 1024 * 1024;
let stores: Stores;
let inst: TicketingInstance;
let server: Server;
let base = '';
let owner: TestUser;
let admin: TestUser;
let agent: TestUser;
let viewer: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    storage: {
      limits: { tiers: { unverified: 50 * MIB, demo: 50 * MIB, verified: 50 * MIB } },
      measure: () => Promise.resolve(0),
    },
  });
  ({ server, base } = await listen(inst));
  await resetDatabase(stores.db);
  owner = await createUser(inst);
  admin = await addMember(inst, owner, owner.workspaceId, 'admin');
  agent = await addMember(inst, owner, owner.workspaceId, 'agent');
  viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
  outsider = await createUser(inst);
}, 120_000);

afterAll(async () => {
  server.close();
  await inst.api.stop();
  await stopStores(stores);
});

const ws = (u: TestUser, workspaceId = u.workspaceId) => `${API}/workspaces/${workspaceId}`;
const del = (u: TestUser, id: string, query = '', workspaceId = u.workspaceId) =>
  request(inst.app)
    .delete(`${ws(u, workspaceId)}/tickets/${id}${query}`)
    .set(bearer(u.accessToken));
const restore = (u: TestUser, id: string, workspaceId = u.workspaceId) =>
  request(inst.app)
    .post(`${ws(u, workspaceId)}/ticket-trash/${id}/restore`)
    .set(bearer(u.accessToken));
const purge = (u: TestUser, id: string, confirmNumber: number, workspaceId = u.workspaceId) =>
  request(inst.app)
    .delete(`${ws(u, workspaceId)}/ticket-trash/${id}`)
    .set(bearer(u.accessToken))
    .send({ confirmNumber });
const trash = async (u: TestUser) => {
  const res = await request(inst.app)
    .get(`${ws(u)}/ticket-trash`)
    .set(bearer(u.accessToken));
  expect(res.status).toBe(200);
  return ticketTrashResponseSchema.parse(res.body).tickets;
};
const listIds = async (u: TestUser, query = '') =>
  (
    (
      await request(inst.app)
        .get(`${ws(u)}/tickets?limit=100${query}`)
        .set(bearer(u.accessToken))
    ).body.tickets as { id: string }[]
  ).map((t) => t.id);

const mongo = () => {
  const db = stores.mongo.connection.db;
  if (!db) throw new Error('mongo not connected');
  return db;
};
const count = (collection: string, filter: object) =>
  mongo().collection(collection).countDocuments(filter);
const auditActions = (workspaceId: string, targetId: string) =>
  runAsSystem('test read', async () =>
    (
      await stores.db
        .selectFrom('audit_logs')
        .select(['action', 'actor_type', 'meta'])
        .where('audit_logs.workspace_id', '=', workspaceId)
        .where('audit_logs.target_id', '=', targetId)
        .execute()
    ).map((r) => r.action),
  );

describe('authorisation and tenancy', () => {
  it('lets owners and admins delete; agents and viewers get 403; other workspaces get 404', async () => {
    const t1 = await createTicket(inst, owner);
    expect((await del(agent, t1.id)).status).toBe(403);
    expect((await del(viewer, t1.id)).status).toBe(403);
    expect((await del(outsider, t1.id, '', owner.workspaceId)).status).toBe(404);
    // A valid id of workspace A under workspace B's path (IDOR): not found there.
    expect((await del(outsider, t1.id)).status).toBe(404);
    for (const u of [agent, viewer]) {
      expect(
        (
          await request(inst.app)
            .get(`${ws(u)}/ticket-trash`)
            .set(bearer(u.accessToken))
        ).status,
      ).toBe(403);
      expect((await restore(u, t1.id)).status).toBe(403);
      expect((await purge(u, t1.id, t1.number)).status).toBe(403);
      expect(
        (
          await request(inst.app)
            .post(`${ws(u)}/tickets/bulk-delete`)
            .set(bearer(u.accessToken))
            .send({ ticketIds: [t1.id] })
        ).status,
      ).toBe(403);
    }
    expect((await listIds(owner)).includes(t1.id)).toBe(true);

    const byAdmin = await del(admin, t1.id);
    expect(byAdmin.status).toBe(200);
    const trashed = trashedTicketSchema.parse(byAdmin.body);
    expect(trashed.deletion.deletedBy).toBe(admin.userId);
    expect(trashed.deletion.reason).toBe('deleted');
    expect(Date.parse(trashed.deletion.purgeAfter) - Date.parse(trashed.deletion.deletedAt)).toBe(
      30 * DAY,
    );

    // Another workspace's admin sees nothing of it and cannot act on it.
    expect(await trash(outsider)).toEqual([]);
    expect((await restore(outsider, t1.id)).status).toBe(404);
    expect((await purge(outsider, t1.id, t1.number)).status).toBe(404);
    expect((await restore(outsider, t1.id, owner.workspaceId)).status).toBe(404);
  });

  it('refuses API keys (deletion is a signed-in member action)', async () => {
    const t = await createTicket(inst, owner);
    const key = await request(inst.app)
      .post(`${ws(owner)}/api-keys`)
      .set(bearer(owner.accessToken))
      .send({ name: 'all', scopes: ['tickets.read', 'tickets.update'] });
    expect(key.status).toBe(201);
    const res = await request(inst.app)
      .delete(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(key.body.secret as string));
    expect([401, 403]).toContain(res.status);
    expect((await listIds(owner)).includes(t.id)).toBe(true);
  });
});

describe('soft delete', () => {
  it('removes the ticket from every normal view, search, count and thread read', async () => {
    const t = await createTicket(inst, owner, { subject: 'Zebra crossing refund' });
    const note = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/notes`)
      .set(bearer(owner.accessToken))
      .send({ text: 'internal' });
    expect(note.status).toBe(201);
    const messageId = note.body.message.id as string;
    const view = await request(inst.app)
      .post(`${ws(owner)}/views`)
      .set(bearer(owner.accessToken))
      .send({ name: 'Zebra', filters: { q: 'zebra' } });
    expect(view.status).toBe(201);
    const countsBefore = await request(inst.app)
      .get(`${ws(owner)}/ticket-counts`)
      .set(bearer(owner.accessToken));
    expect(countsBefore.body.views[view.body.view.id as string]).toBe(1);

    expect((await del(owner, t.id)).status).toBe(200);

    expect(await listIds(owner)).not.toContain(t.id);
    expect(await listIds(owner, '&q=zebra')).toEqual([]);
    expect(await listIds(owner, `&q=%23${String(t.number)}`)).toEqual([]);
    const get = await request(inst.app)
      .get(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken));
    expect(get.status).toBe(404);
    for (const path of [`messages`, `messages/${messageId}`, 'ai']) {
      const r = await request(inst.app)
        .get(`${ws(owner)}/tickets/${t.id}/${path}`)
        .set(bearer(owner.accessToken));
      expect(r.status, path).toBe(404);
    }
    const reply = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'Hello?' });
    expect(reply.status).toBe(404);
    const update = await request(inst.app)
      .patch(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken))
      .send({ priority: 'high' });
    expect(update.status).toBe(404);
    const bulk = await request(inst.app)
      .post(`${ws(owner)}/tickets/bulk`)
      .set(bearer(owner.accessToken))
      .send({ ticketIds: [t.id], action: { type: 'status', status: 'closed' } });
    expect(bulk.body.results[0].outcome).toBe('not_found');
    // Counts are cached for 5 s per caller; a new caller sees the fresh numbers.
    const counts = await request(inst.app)
      .get(`${ws(admin)}/ticket-counts`)
      .set(bearer(admin.accessToken));
    expect(counts.body.views[view.body.view.id as string] ?? 0).toBe(0);

    const inTrash = await trash(owner);
    expect(inTrash.map((x) => x.ticket.id)).toContain(t.id);
    expect((await del(owner, t.id)).status).toBe(404); // already deleted
  });

  it('streams ticket.deleted and ticket.restored, and audits both', async () => {
    const t = await createTicket(inst, owner);
    const stream = await openSse(base, owner.workspaceId, viewer.accessToken);
    try {
      await stream.waitFor((f) => f.some((x) => x.event === 'ready'));
      expect((await del(owner, t.id, '?reason=spam')).status).toBe(200);
      await stream.waitFor((f) => f.some((x) => x.event === 'ticket.deleted'));
      const deleted = stream.events().find((e) => e.type === 'ticket.deleted');
      expect(deleted?.data).toMatchObject({ ticketId: t.id, number: t.number, reason: 'spam' });
      // Ids and labels only: nothing of the conversation travels with the event.
      expect(JSON.stringify(deleted?.data)).not.toContain(t.subject);

      const res = await restore(owner, t.id);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(t.id);
      await stream.waitFor((f) => f.some((x) => x.event === 'ticket.restored'));
    } finally {
      stream.close();
    }
    expect(await listIds(owner)).toContain(t.id);
    expect((await restore(owner, t.id)).status).toBe(404); // not in the trash any more
    await settleJobs(inst);
    const actions = await auditActions(owner.workspaceId, t.id);
    expect(actions).toEqual(expect.arrayContaining(['ticket.deleted', 'ticket.restored']));
  });

  it('bulk deletes and marks as spam; foreign, unknown and repeated ids are not_found', async () => {
    const a = await createTicket(inst, owner);
    const b = await createTicket(inst, owner);
    const foreign = await createTicket(inst, outsider);
    const unknown = new mongoose.Types.ObjectId().toHexString();
    const res = await request(inst.app)
      .post(`${ws(admin)}/tickets/bulk-delete`)
      .set(bearer(admin.accessToken))
      .send({ ticketIds: [a.id, b.id, foreign.id, unknown], reason: 'spam' });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { id: a.id, outcome: 'deleted' },
      { id: b.id, outcome: 'deleted' },
      { id: foreign.id, outcome: 'not_found' },
      { id: unknown, outcome: 'not_found' },
    ]);
    const again = await request(inst.app)
      .post(`${ws(admin)}/tickets/bulk-delete`)
      .set(bearer(admin.accessToken))
      .send({ ticketIds: [a.id] });
    expect(again.body.results[0].outcome).toBe('not_found');
    const spam = (await trash(owner)).filter((x) => [a.id, b.id].includes(x.ticket.id));
    expect(spam.map((x) => x.deletion.reason)).toEqual(['spam', 'spam']);
    expect(await listIds(outsider)).toContain(foreign.id);
    const invalid = await request(inst.app)
      .post(`${ws(admin)}/tickets/bulk-delete`)
      .set(bearer(admin.accessToken))
      .send({ ticketIds: [a.id, a.id] });
    expect(invalid.status).toBe(400);
  });

  it('restores only inside the 30-day window; older tickets leave the trash list', async () => {
    const t = await createTicket(inst, owner);
    expect((await del(owner, t.id)).status).toBe(200);
    const start = inst.clock.now().getTime();
    try {
      inst.clock.set(start + 31 * DAY);
      expect((await trash(owner)).map((x) => x.ticket.id)).not.toContain(t.id);
      expect((await restore(owner, t.id)).status).toBe(404);
    } finally {
      inst.clock.set(start);
    }
    expect((await restore(owner, t.id)).status).toBe(200);
  });

  it('a breach whose check ran while the ticket was in the trash is recorded after the restore', async () => {
    const MIN = 60_000;
    const u = await createUser(inst);
    const policy = await request(inst.app)
      .put(`${ws(u)}/sla-policies/normal`)
      .set(bearer(u.accessToken))
      .send({ firstResponseMins: 30, resolutionMins: 240 });
    expect(policy.status, policy.text).toBe(200);
    const t = await createTicket(inst, u);
    expect(t.sla.firstResponseDueAt).not.toBeNull();
    expect((await del(u, t.id)).status).toBe(200);
    const start = inst.clock.now().getTime();
    try {
      // The deadline passes in the trash: its check runs, finds no live ticket and is done
      // (kept for a day under the same key, so a plain enqueue at restore would be a no-op).
      inst.clock.set(start + 31 * MIN);
      await settleJobs(inst);
      expect((await restore(u, t.id)).status).toBe(200);
      await settleJobs(inst);
      const res = await request(inst.app)
        .get(`${ws(u)}/tickets/${t.id}`)
        .set(bearer(u.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.ticket.sla.firstResponseBreachedAt).toBe(t.sla.firstResponseDueAt);
      expect(res.body.ticket.sla.breached).toBe(true);
    } finally {
      inst.clock.set(start);
    }
  });

  it('detaches widget visitors so a deleted conversation cannot be continued', async () => {
    const t = await createTicket(inst, owner);
    await mongo()
      .collection('widget_visitors')
      .insertOne({
        _id: 'VISITOR0000000000000000001' as never,
        workspaceId: owner.workspaceId,
        ticketId: t.id,
        createdAt: new Date(),
      });
    expect((await del(owner, t.id)).status).toBe(200);
    const visitor = await mongo()
      .collection('widget_visitors')
      .findOne({ _id: 'VISITOR0000000000000000001' as never });
    expect(visitor?.['ticketId']).toBeNull();
  });

  it('a restore gives the conversation back to its visitor unless they started a new one', async () => {
    const t = await createTicket(inst, owner);
    const visitors = mongo().collection('widget_visitors');
    await visitors.insertMany([
      {
        _id: 'VISITOR0000000000000000002' as never,
        workspaceId: owner.workspaceId,
        ticketId: t.id,
      },
      {
        _id: 'VISITOR0000000000000000003' as never,
        workspaceId: owner.workspaceId,
        ticketId: t.id,
      },
    ]);
    expect((await del(owner, t.id)).status).toBe(200);
    // The second visitor wrote again meanwhile and has a new conversation.
    const fresh = String(new mongoose.Types.ObjectId());
    await visitors.updateOne(
      { _id: 'VISITOR0000000000000000003' as never },
      { $set: { ticketId: fresh, detachedTicketId: null } },
    );
    expect((await restore(owner, t.id)).status).toBe(200);
    const [back, moved] = await Promise.all([
      visitors.findOne({ _id: 'VISITOR0000000000000000002' as never }),
      visitors.findOne({ _id: 'VISITOR0000000000000000003' as never }),
    ]);
    expect(back).toMatchObject({ ticketId: t.id, detachedTicketId: null });
    expect(moved?.['ticketId']).toBe(fresh);
  });

  it('a reply still queued when the ticket is deleted is held as failed, then sent after the restore', async () => {
    const user = await createUser(inst);
    await createChannel(inst, user);
    const t = await createTicket(inst, user, { customer: { email: 'held.reply@example.com' } });
    const { runner } = inst.api.ticketing;
    await runner.stop();
    let replyId = '';
    try {
      const reply = await request(inst.app)
        .post(`${ws(user)}/tickets/${t.id}/replies`)
        .set(bearer(user.accessToken))
        .send({ text: 'Your refund is on its way.' });
      expect(reply.status).toBe(201);
      replyId = reply.body.message.id as string;
      expect((await del(user, t.id)).status).toBe(200);
    } finally {
      runner.start();
    }
    await settleJobs(inst);
    expect(ticketMails(inst, 'held.reply@example.com')).toHaveLength(0);
    const held = await mongo()
      .collection('messages')
      .findOne({ _id: new mongoose.Types.ObjectId(replyId) });
    expect(held?.['delivery']).toMatchObject({
      status: 'failed',
      lastError: 'Not sent: the ticket was deleted before sending',
    });

    expect((await restore(user, t.id)).status).toBe(200);
    await settleJobs(inst);
    expect(ticketMails(inst, 'held.reply@example.com')).toHaveLength(1);
    const sent = await request(inst.app)
      .get(`${ws(user)}/tickets/${t.id}`)
      .set(bearer(user.accessToken));
    const message = (sent.body.messages as { id: string; delivery: unknown }[]).find(
      (m) => m.id === replyId,
    );
    expect(message?.delivery).toMatchObject({ status: 'sent', lastError: null });
  });

  it('leaves analytics rollups of deleted tickets out (aggregates of other tickets stay)', async () => {
    const user = await createUser(inst);
    await createTicket(inst, user);
    const gone = await createTicket(inst, user);
    expect((await del(user, gone.id)).status).toBe(200);
    const day = inst.clock.now().toISOString().slice(0, 10);
    const result = await runInTenant({ workspaceId: toWorkspaceId(user.workspaceId) }, () =>
      computeDay(stores.mongo.connection, user.workspaceId, day, 'UTC', inst.clock.now()),
    );
    expect(result?.created.total).toBe(1);
    expect(result?.backlogEnd.total).toBe(1);
  });
});

describe('inbound mail threading to a deleted ticket', () => {
  let channel: CreatedChannel;
  let seq = 0;
  const mail = (headers: Record<string, string>, subject = 'Where is my order?') => ({
    MessageID: `pm-trash-${String(++seq)}`,
    FromFull: { Email: 'ann@example.com', Name: 'Ann' },
    ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
    Subject: subject,
    TextBody: 'Hello',
    Headers: Object.entries({
      'Message-ID': `<trash-${String(Date.now())}-${String(seq)}@mail.example.com>`,
      'Received-SPF':
        'Pass (sender SPF authorized) identity=mailfrom; client-ip=192.0.2.1; envelope-from=ann@example.com',
      ...headers,
    }).map(([Name, Value]) => ({ Name, Value })),
  });
  const post = (body: object) =>
    request(inst.app)
      .post(`${API}/inbound/email/postmark/${channel.routeKey ?? ''}`)
      .set(
        'Authorization',
        `Basic ${Buffer.from(`${channel.basicAuth?.username ?? ''}:${channel.basicAuth?.password ?? ''}`).toString('base64')}`,
      )
      .send(body);

  it('opens a new ticket instead of reviving the deleted one', async () => {
    const user = await createUser(inst);
    channel = await createChannel(inst, user, { webhookProvider: 'postmark' });
    const first = mail({});
    expect((await post(first)).body.status).toBe('accepted');
    const [originalId] = await listIds(user);
    expect(originalId).toBeDefined();
    const original = (first.Headers.find((h) => h.Name === 'Message-ID')?.Value ?? '').trim();
    expect((await del(user, originalId ?? '')).status).toBe(200);

    const reply = mail({ 'In-Reply-To': original, References: original }, 'Re: Where is my order?');
    expect((await post(reply)).body.status).toBe('accepted');
    const live = await listIds(user);
    expect(live).toHaveLength(1);
    expect(live[0]).not.toBe(originalId);
    // The deleted ticket is untouched in the trash.
    const inTrash = (await trash(user)).find((x) => x.ticket.id === originalId);
    expect(inTrash?.ticket.counts.inbound).toBe(1);
  });
});

describe('purge', () => {
  async function seedEverything(user: TestUser, t: Ticket): Promise<void> {
    const oid = new mongoose.Types.ObjectId(t.id);
    const wsId = user.workspaceId;
    const now = new Date();
    await mongo()
      .collection('ai_triage')
      .insertOne({ workspaceId: wsId, ticketId: oid, createdAt: now });
    await mongo()
      .collection('ai_drafts')
      .insertOne({ workspaceId: wsId, ticketId: oid, body: 'draft' });
    await mongo().collection('agent_actions').insertOne({ workspaceId: wsId, ticketId: oid });
    await mongo()
      .collection('ai_calls')
      .insertOne({ workspaceId: wsId, ticketId: oid, purpose: 'x' });
    await mongo().collection('demo_mail').insertOne({ workspaceId: wsId, ticketId: t.id, to: 'a' });
    // A collection added later (e.g. AI chat turns) is found at run time.
    await mongo().collection('ai_chat_turns').insertOne({ workspaceId: wsId, ticketId: oid });
    await mongo()
      .collection('webhook_deliveries')
      .insertOne({
        workspaceId: wsId,
        endpointId: 'ENDPOINT00000000000000000A',
        eventId: `evt_${t.id}`,
        eventType: 'ticket.created',
        body: JSON.stringify({ data: { ticket: { id: t.id, subject: t.subject } } }),
      });
    await mongo()
      .collection('webhook_deliveries')
      .insertOne({
        workspaceId: wsId,
        endpointId: 'ENDPOINT00000000000000000A',
        eventId: `evt_other_${t.id}`,
        eventType: 'ticket.created',
        body: '{"other":"ticket"}',
      });
    await mongo()
      .collection('jobs')
      .insertOne({
        type: 'sla.check',
        workspaceId: wsId,
        status: 'queued',
        payload: { ticketId: t.id },
        runAt: new Date(now.getTime() + DAY),
      });
    await mongo()
      .collection('inbound_receipts')
      .insertOne({ workspaceId: wsId, providerMessageId: `r-${t.id}`, ticketId: oid });
    const bucket = new mongoose.mongo.GridFSBucket(mongo(), { bucketName: 'attachments' });
    await pipeline(
      Readable.from([Buffer.alloc(1024, 1)]),
      bucket.openUploadStream('photo.png', {
        metadata: { workspaceId: wsId, ticketId: t.id },
      }),
    );
  }

  it('erases now only with the typed number, only from the trash, and leaves nothing behind', async () => {
    const user = await createUser(inst);
    const t = await createTicket(inst, user, { customer: { email: 'erase.me@example.com' } });
    const other = await createTicket(inst, user, { customer: { email: 'keep@example.com' } });
    await request(inst.app)
      .post(`${ws(user)}/tickets/${t.id}/notes`)
      .set(bearer(user.accessToken))
      .send({ text: 'note' });
    await seedEverything(user, t);
    const oid = new mongoose.Types.ObjectId(t.id);
    const ledgerBefore =
      (await storageUsageModel(stores.mongo.connection).findById(user.workspaceId).lean())?.bytes ??
      0;

    expect((await purge(user, t.id, t.number)).status).toBe(404); // live tickets are deleted first
    expect((await del(user, t.id)).status).toBe(200);
    const wrong = await purge(user, t.id, t.number + 1);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.reason).toBe('CONFIRMATION_MISMATCH');
    expect((await purge(admin, t.id, t.number, user.workspaceId)).status).toBe(404); // not a member
    expect((await purge(user, t.id, t.number)).status).toBe(204);

    const scope = { workspaceId: user.workspaceId };
    expect(await count('tickets', { ...scope, _id: oid })).toBe(0);
    for (const c of [
      'messages',
      'ai_triage',
      'ai_drafts',
      'agent_actions',
      'ai_calls',
      'ai_chat_turns',
    ]) {
      expect(await count(c, { ...scope, ticketId: oid }), c).toBe(0);
    }
    expect(await count('demo_mail', { ...scope, ticketId: t.id })).toBe(0);
    expect(await count('webhook_deliveries', { ...scope, body: { $regex: t.id } })).toBe(0);
    expect(await count('webhook_deliveries', scope)).toBe(1); // the unrelated delivery stays
    expect(
      await count('events', {
        ...scope,
        $or: [{ 'data.ticketId': t.id }, { 'data.ticket.id': t.id }],
      }),
    ).toBe(0);
    expect(await count('jobs', { ...scope, 'payload.ticketId': t.id, status: 'queued' })).toBe(0);
    expect(await count('attachments.files', { 'metadata.ticketId': t.id })).toBe(0);
    expect(await count('attachments.chunks', {})).toBe(0);
    expect(await count('customers', { ...scope, email: 'erase.me@example.com' })).toBe(0);
    expect(await count('customers', { ...scope, email: 'keep@example.com' })).toBe(1);
    const receipt = await mongo()
      .collection('inbound_receipts')
      .findOne({ ...scope, providerMessageId: `r-${t.id}` });
    expect(receipt?.['ticketId']).toBeNull();
    // The other ticket is untouched.
    expect(await listIds(user)).toEqual([other.id]);
    const ledgerAfter =
      (await storageUsageModel(stores.mongo.connection).findById(user.workspaceId).lean())?.bytes ??
      0;
    expect(ledgerAfter).toBeLessThan(ledgerBefore);

    expect((await purge(user, t.id, t.number)).status).toBe(404); // gone
    await settleJobs(inst);
    expect(await auditActions(user.workspaceId, t.id)).toEqual(
      expect.arrayContaining(['ticket.created', 'ticket.deleted', 'ticket.purged']),
    );
  });

  it('parallel permanent deletes: one runs, the others are refused; one audit entry; bytes released once', async () => {
    const user = await createUser(inst);
    const t = await createTicket(inst, user, { customer: { email: 'race.me@example.com' } });
    for (let i = 0; i < 3; i++) {
      await request(inst.app)
        .post(`${ws(user)}/tickets/${t.id}/notes`)
        .set(bearer(user.accessToken))
        .send({ text: `note ${String(i)}` });
    }
    expect((await del(user, t.id)).status).toBe(200);
    const oid = new mongoose.Types.ObjectId(t.id);
    const scope = { workspaceId: user.workspaceId };
    // A stale claim from a crashed purge: the claim then only changes the date's value, so the
    // ticket's size measured here is the size the purge gives back.
    await mongo()
      .collection('tickets')
      .updateOne(
        { _id: oid },
        { $set: { purgeStartedAt: new Date(inst.clock.now().getTime() - 3_600_000) } },
      );
    const sizeOf = async (collection: string, filter: object) =>
      (
        await mongo()
          .collection(collection)
          .aggregate<{ b: number }>([
            { $match: { ...scope, ...filter } },
            { $group: { _id: null, b: { $sum: { $bsonSize: '$$ROOT' } } } },
          ])
          .toArray()
      )[0]?.b ?? 0;
    const expected =
      (await sizeOf('tickets', { _id: oid })) +
      (await sizeOf('messages', { ticketId: oid })) +
      (await sizeOf('customers', { email: 'race.me@example.com' }));
    const ledger = async () =>
      (await storageUsageModel(stores.mongo.connection).findById(user.workspaceId).lean())?.bytes ??
      0;
    // A known ledger well above what the purge gives back (the ledger never goes below zero).
    await storageUsageModel(stores.mongo.connection).updateOne(
      { _id: user.workspaceId },
      { $set: { bytes: 10 * MIB } },
      { upsert: true },
    );
    const before = await ledger();

    const statuses = (
      await Promise.all(Array.from({ length: 4 }, () => purge(user, t.id, t.number)))
    ).map((r) => r.status);
    expect(statuses.filter((s) => s === 204)).toHaveLength(1);
    expect(statuses.filter((s) => s !== 204).every((s) => s === 409 || s === 404)).toBe(true);
    expect(before - (await ledger())).toBe(expected);
    await settleJobs(inst);
    expect(
      (await auditActions(user.workspaceId, t.id)).filter((a) => a === 'ticket.purged'),
    ).toHaveLength(1);
    // The one entry names who purged and what went, and the audit log API shows it.
    const log = await request(inst.app)
      .get(`${ws(user)}/audit-logs`)
      .query({ action: 'ticket.purged', limit: 100 })
      .set(bearer(user.accessToken));
    expect(log.status).toBe(200);
    const entries = (
      log.body as {
        entries: {
          targetId: string | null;
          actorType: string;
          actorId: string | null;
          meta: Record<string, unknown>;
        }[];
      }
    ).entries.filter((e) => e.targetId === t.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actorType: 'user',
      actorId: user.userId,
      meta: { number: t.number, trigger: 'manual' },
    });
    // Ticket, 3 notes and the customer at least.
    expect(entries[0]?.meta['documents']).toBeGreaterThanOrEqual(5);
  });

  it('a purge in progress holds the ticket (409 PURGE_IN_PROGRESS); a stalled one is taken over after the lease', async () => {
    const user = await createUser(inst);
    const t = await createTicket(inst, user);
    expect((await del(user, t.id)).status).toBe(200);
    const tickets = mongo().collection('tickets');
    const oid = new mongoose.Types.ObjectId(t.id);
    await tickets.updateOne({ _id: oid }, { $set: { purgeStartedAt: inst.clock.now() } });
    const busy = await purge(user, t.id, t.number);
    expect(busy.status).toBe(409);
    expect(busy.body.error.reason).toBe('PURGE_IN_PROGRESS');
    // A purge that started 16 minutes ago crashed: the next one finishes the job.
    await tickets.updateOne(
      { _id: oid },
      { $set: { purgeStartedAt: new Date(inst.clock.now().getTime() - 16 * 60_000) } },
    );
    expect((await purge(user, t.id, t.number)).status).toBe(204);
    expect(await count('tickets', { _id: oid })).toBe(0);
  });

  it('the retention sweep purges tickets deleted more than 30 days ago, and only those', async () => {
    const user = await createUser(inst);
    const old = await createTicket(inst, user);
    const recent = await createTicket(inst, user);
    expect((await del(user, old.id)).status).toBe(200);
    const start = inst.clock.now().getTime();
    inst.clock.set(start + 20 * DAY);
    try {
      expect((await del(user, recent.id)).status).toBe(200);
      inst.clock.set(start + 31 * DAY);
      const sweeper = new RetentionSweeper({
        connection: stores.mongo.connection,
        db: stores.db,
        logger: silentLogger,
        now: () => inst.clock.now(),
        purgeTrashedTickets: (before) => inst.api.ticketing.trash.purgeExpired(before),
      });
      const run = await sweeper.runOnce();
      // Tickets deleted by earlier tests of this file are past the window too.
      expect(run.purgedTickets).toBeGreaterThanOrEqual(1);
      expect(await count('tickets', { _id: new mongoose.Types.ObjectId(old.id) })).toBe(0);
      expect(await count('tickets', { _id: new mongoose.Types.ObjectId(recent.id) })).toBe(1);
      expect((await trash(user)).map((x) => x.ticket.id)).toEqual([recent.id]);
      await settleJobs(inst);
      const rows = await runAsSystem('test read', () =>
        stores.db
          .selectFrom('audit_logs')
          .select(['actor_type', 'meta'])
          .where('audit_logs.action', '=', 'ticket.purged')
          .where('audit_logs.target_id', '=', old.id)
          .execute(),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.actor_type).toBe('system');
      const meta = (
        typeof rows[0]?.meta === 'string' ? JSON.parse(rows[0].meta) : rows[0]?.meta
      ) as Record<string, unknown>;
      expect(meta).toMatchObject({ number: old.number, trigger: 'retention' });
      expect(meta['documents']).toBeGreaterThanOrEqual(1);
    } finally {
      inst.clock.set(start);
    }
  });
});
