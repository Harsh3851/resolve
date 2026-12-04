/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import type { Server } from 'node:http';
import {
  attachmentCountLabel,
  NOTIFICATION_CAP_PER_USER,
  NOTIFICATION_RETENTION_DAYS,
  notificationListResponseSchema,
  type Notification,
} from '@resolve/shared';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notificationModel } from '../../src/infra/mongo/models/notifications.js';
import { eventModel } from '../../src/infra/mongo/outbox.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { purgeWorkspace } from '../../src/infra/retention/purge.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import {
  NOTIFICATION_FANOUT_JOB,
  NotificationsService,
  TRIM_MARGIN,
  type FanoutPayload,
  type Recipient,
} from '../../src/modules/notifications/service.js';
import { REPLAY_LIMIT } from '../../src/modules/realtime/router.js';
import type { TenantContext } from '../../src/modules/context.js';
import {
  addMember,
  API,
  bearer,
  createUser,
  PASSWORD,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { HashEmbeddings } from '../helpers/kb-harness.js';
import { silentLogger } from '../helpers/test-app.js';
import {
  createTicket,
  listen,
  openSse,
  settleJobs,
  startTicketingInstance,
  type SseStream,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/**
 * Notification centre (ADR-0024): who is told about what, per-member feeds and read state,
 * recipient-only live delivery, idempotent fan-out, cap and TTL, and erasure paths.
 */

const SHOP = 'https://shop.example';
const MIN = 60_000;
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(120, 0x41),
]);

let stores: Stores;
let inst: TicketingInstance;
let server: Server;
let base = '';
const streams: SseStream[] = [];
let ipCounter = 0;
const nextIp = () => `203.0.113.${String((++ipCounter % 250) + 1)}`;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    trustProxy: true,
    kb: { embeddings: new HashEmbeddings() },
    notifications: { listsPerMinute: 10_000, marksPerMinute: 10_000 },
    ticketing: {
      config: {
        sse: { heartbeatMs: 5_000, maxPerUser: 5, maxPerWorkspace: 500, maxPerInstance: 2_000 },
      },
    },
  });
  await inst.api.init();
  ({ server, base } = await listen(inst));
}, 180_000);
afterAll(async () => {
  for (const s of streams) s.close();
  await inst.api.stop();
  await new Promise((r) => server.close(r));
  await stopStores(stores);
});
beforeEach(async () => {
  for (const s of streams.splice(0)) s.close();
  await resetDatabase(stores.db);
});

const ws = (u: { workspaceId: string }) => `${API}/workspaces/${u.workspaceId}`;
const conn = () => stores.mongo.connection;

/** Waits until no notification fan-out job is due or running. */
async function settleFanout(): Promise<void> {
  const { queue, runner } = inst.api.ticketing;
  const started = Date.now();
  for (;;) {
    await runner.idle();
    const busy = await runAsSystem('test: settle notification jobs', () =>
      queue.model.countDocuments({
        type: NOTIFICATION_FANOUT_JOB,
        $or: [{ status: 'queued', runAt: op({ $lte: inst.clock.now() }) }, { status: 'running' }],
      }),
    );
    if (busy === 0) return;
    if (Date.now() - started > 15_000) throw new Error('notification jobs did not settle');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function feed(u: TestUser, query = '') {
  const res = await request(inst.app)
    .get(`${ws(u)}/notifications${query}`)
    .set(bearer(u.accessToken));
  expect(res.status).toBe(200);
  return notificationListResponseSchema.parse(res.body);
}

async function team() {
  const owner = await createUser(inst, { displayName: 'Olivia Owner' });
  const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
  const viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
  return { owner, agent, viewer };
}

async function sse(u: TestUser) {
  const s = await openSse(base, u.workspaceId, u.accessToken);
  streams.push(s);
  await s.waitFor((f) => f.some((x) => x.event === 'ready'));
  return s;
}

async function assign(by: TestUser, ticketId: string, assigneeId: string | null) {
  const res = await request(inst.app)
    .post(`${ws(by)}/tickets/${ticketId}/assign`)
    .set(bearer(by.accessToken))
    .send({ assigneeId });
  expect(res.status).toBe(200);
}

/** Runs a fan-out job body directly (AI handover and idempotency cases). */
function fanout(workspaceId: string, payload: FanoutPayload) {
  return runInTenant({ workspaceId: toWorkspaceId(workspaceId) }, () =>
    inst.api.notifications.service.fanout(workspaceId, payload),
  );
}

describe('who is notified', () => {
  it('a new ticket reaches every member but its creator, with a short snippet', async () => {
    const { owner, agent, viewer } = await team();
    const t = await createTicket(inst, owner, {
      text: `The box was crushed.\n\n${'x'.repeat(400)}`,
    });
    await settleFanout();
    expect((await feed(owner)).notifications).toEqual([]);
    for (const member of [agent, viewer]) {
      const f = await feed(member);
      expect(f.unreadCount).toBe(1);
      expect(f.notifications).toHaveLength(1);
      const [n] = f.notifications;
      expect(n).toMatchObject({
        type: 'ticket_created',
        ticketId: t.id,
        ticketNumber: t.number,
        subject: 'Order arrived damaged',
        actorLabel: 'Casey Customer',
        readAt: null,
      });
      expect(n?.snippet.startsWith('The box was crushed. xxx')).toBe(true);
      expect(n?.snippet.length).toBeLessThanOrEqual(160);
    }
  });

  it('widget chats: anonymous visitors are "Website visitor"; replies go to the assignee only', async () => {
    const { owner, agent, viewer } = await team();
    const settings = await request(inst.app)
      .patch(`${ws(owner)}/widget`)
      .set(bearer(owner.accessToken))
      .send({ enabled: true, allowedOrigins: [SHOP] });
    expect(settings.status).toBe(200);
    const ip = nextIp();
    const session = await request(inst.app)
      .post(`${API}/widget/sessions`)
      .set('Origin', SHOP)
      .set('X-Forwarded-For', ip)
      .send({ key: settings.body.publicKey, name: 'Totally The CEO' });
    expect(session.status).toBe(201);
    const say = (text: string) =>
      request(inst.app)
        .post(`${API}/widget/messages`)
        .set({ Authorization: `Bearer ${String(session.body.token)}`, Origin: SHOP })
        .set('X-Forwarded-For', ip)
        .send({ text });
    expect((await say('Hi, my parcel is lost')).status).toBeLessThan(300);
    await settleFanout();
    // A visitor is not a member: everyone hears about the new chat, the owner included.
    const [first] = (await feed(owner)).notifications;
    expect(first).toMatchObject({ type: 'ticket_created', actorLabel: 'Website visitor' });
    expect(first?.snippet).toBe('Hi, my parcel is lost');

    await assign(owner, first?.ticketId ?? '', agent.userId);
    await settleFanout();
    const assigned = (await feed(agent)).notifications[0];
    expect(assigned).toMatchObject({ type: 'ticket_assigned', actorLabel: 'Olivia Owner' });
    expect((await feed(owner)).notifications.map((n) => n.type)).toEqual(['ticket_created']);

    expect((await say('Any news?')).status).toBeLessThan(300);
    await settleFanout();
    expect((await feed(agent)).notifications.map((n) => n.type)).toEqual([
      'customer_reply',
      'ticket_assigned',
      'ticket_created',
    ]);
    expect((await feed(agent)).notifications[0]?.snippet).toBe('Any news?');
    expect((await feed(viewer)).notifications.map((n) => n.type)).toEqual(['ticket_created']);
    expect((await feed(owner)).notifications.map((n) => n.type)).toEqual(['ticket_created']);
  });

  it('a file sent without text is announced by the attachment label, never an empty snippet', async () => {
    const { owner, agent } = await team();
    const settings = await request(inst.app)
      .patch(`${ws(owner)}/widget`)
      .set(bearer(owner.accessToken))
      .send({ enabled: true, allowedOrigins: [SHOP] });
    expect(settings.status).toBe(200);
    const ip = nextIp();
    const session = await request(inst.app)
      .post(`${API}/widget/sessions`)
      .set('Origin', SHOP)
      .set('X-Forwarded-For', ip)
      .send({ key: settings.body.publicKey });
    expect(session.status).toBe(201);
    const sendFile = async (name: string) => {
      const res = await request(inst.app)
        .post(`${API}/widget/attachments`)
        .set({ Authorization: `Bearer ${String(session.body.token)}`, Origin: SHOP })
        .set('X-Forwarded-For', ip)
        .attach('file', PNG, { filename: name, contentType: 'image/png' });
      expect(res.status, res.text).toBe(201);
      // The message itself carries no text: the label exists only in previews.
      expect(res.body.message.text).toBe('');
    };

    // The conversation opens with a file and nothing else.
    await sendFile('broken-screen.png');
    await settleFanout();
    const [created] = (await feed(owner)).notifications;
    expect(created).toMatchObject({ type: 'ticket_created', actorLabel: 'Website visitor' });
    expect(created?.snippet).toBe(attachmentCountLabel(1));
    expect(created?.snippet).not.toContain('broken-screen.png');

    // A later file-only message to the assignee reads the same way.
    await assign(owner, created?.ticketId ?? '', agent.userId);
    await sendFile('second.png');
    await settleFanout();
    const [reply] = (await feed(agent)).notifications;
    expect(reply).toMatchObject({ type: 'customer_reply', ticketId: created?.ticketId });
    expect(reply?.snippet).toBe(attachmentCountLabel(1));

    // No notification of either kind was stored with an empty snippet.
    const stored = await runAsSystem('test: read notification snippets', () =>
      notificationModel(conn())
        .find({ type: op({ $in: ['ticket_created', 'customer_reply'] }) })
        .lean(),
    );
    expect(stored.length).toBeGreaterThanOrEqual(3);
    expect(stored.every((n) => n.snippet.trim().length > 0)).toBe(true);
  });

  it('taking a ticket yourself is not news; reassigning by someone else is', async () => {
    const { owner, agent } = await team();
    const t = await createTicket(inst, owner);
    await assign(agent, t.id, agent.userId);
    await settleFanout();
    expect((await feed(agent)).notifications.map((n) => n.type)).toEqual(['ticket_created']);
    await assign(owner, t.id, owner.userId);
    await assign(owner, t.id, agent.userId);
    await settleFanout();
    expect((await feed(agent)).notifications.map((n) => n.type)).toEqual([
      'ticket_assigned',
      'ticket_created',
    ]);
    // The owner assigned the ticket to themselves: no notification for that.
    expect((await feed(owner)).notifications).toEqual([]);
  });

  it('an SLA breach goes to everyone while unassigned (the system acted, so the creator too)', async () => {
    const { owner, agent } = await team();
    const policy = await request(inst.app)
      .put(`${ws(owner)}/sla-policies/high`)
      .set(bearer(owner.accessToken))
      .send({ firstResponseMins: 30, resolutionMins: 240 });
    expect(policy.status).toBe(200);
    await createTicket(inst, owner, { priority: 'high' });
    inst.clock.advance(31 * MIN);
    await settleJobs(inst);
    await settleFanout();
    const breach = (await feed(owner)).notifications.find((n) => n.type === 'sla_breached');
    expect(breach).toMatchObject({ slaKind: 'first_response', snippet: '' });
    expect((await feed(agent)).notifications.map((n) => n.type)).toEqual([
      'sla_breached',
      'ticket_created',
    ]);
  });

  it('AI handovers reach everyone; deleted tickets notify no one; re-runs are idempotent', async () => {
    const { owner, agent, viewer } = await team();
    const t = await createTicket(inst, owner);
    await settleFanout();
    const payload: FanoutPayload = {
      kind: 'ai_handover',
      ticketId: t.id,
      seq: 900_001,
      at: inst.clock.now().toISOString(),
      actorType: 'system',
      actorId: null,
      preview: null,
      slaKind: null,
      handoverReason: 'customer_requested',
      assigneeId: null,
    };
    expect(await fanout(owner.workspaceId, payload)).toBe(3);
    expect(await fanout(owner.workspaceId, payload)).toBe(0);
    for (const u of [owner, agent, viewer]) {
      const handovers = (await feed(u)).notifications.filter((n) => n.type === 'ai_handover');
      expect(handovers).toHaveLength(1);
      expect(handovers[0]?.handoverReason).toBe('customer_requested');
    }
    const del = await request(inst.app)
      .delete(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken));
    expect(del.status).toBe(200);
    expect(await fanout(owner.workspaceId, { ...payload, seq: 900_002 })).toBe(0);
    await expect(fanout(owner.workspaceId, { ...payload, kind: 'nope' as never })).rejects.toThrow(
      /invalid notifications.fanout payload/,
    );
  });
});

describe('feeds and read state', () => {
  it('pages newest first and keeps each member to their own feed', async () => {
    const { owner, agent } = await team();
    for (let i = 0; i < 5; i++) await createTicket(inst, owner, { subject: `Ticket ${String(i)}` });
    await settleFanout();
    const p1 = await feed(agent, '?limit=2');
    expect(p1.notifications.map((n) => n.subject)).toEqual(['Ticket 4', 'Ticket 3']);
    expect(p1.unreadCount).toBe(5);
    expect(p1.nextBefore).toBe(p1.notifications[1]?.id);
    const p2 = await feed(agent, `?limit=2&before=${p1.nextBefore ?? ''}`);
    expect(p2.notifications.map((n) => n.subject)).toEqual(['Ticket 2', 'Ticket 1']);
    const p3 = await feed(agent, `?limit=2&before=${p2.nextBefore ?? ''}`);
    expect(p3.notifications.map((n) => n.subject)).toEqual(['Ticket 0']);
    expect(p3.nextBefore).toBeNull();
    const bad = await request(inst.app)
      .get(`${ws(agent)}/notifications?before=nope&limit=500`)
      .set(bearer(agent.accessToken));
    expect(bad.status).toBe(400);
  });

  it('marks one, a ticket’s, or all read; another member’s notification is a 404 and stays unread', async () => {
    const { owner, agent, viewer } = await team();
    const a = await createTicket(inst, owner, { subject: 'A' });
    await createTicket(inst, owner, { subject: 'B' });
    await createTicket(inst, owner, { subject: 'C' });
    await settleFanout();
    const agentFeed = await feed(agent);
    const viewerFeed = await feed(viewer);
    const viewersItem = viewerFeed.notifications[0] as Notification;

    // Another member's id: 404, and their item is untouched.
    const foreign = await request(inst.app)
      .post(`${ws(agent)}/notifications/${viewersItem.id}/read`)
      .set(bearer(agent.accessToken));
    expect(foreign.status).toBe(404);
    expect((await feed(viewer)).unreadCount).toBe(3);

    const target = agentFeed.notifications[0] as Notification;
    const one = await request(inst.app)
      .post(`${ws(agent)}/notifications/${target.id}/read`)
      .set(bearer(agent.accessToken));
    expect(one.status).toBe(200);
    expect(one.body.unreadCount).toBe(2);
    expect(one.body.notification.readAt).not.toBeNull();
    // Idempotent.
    const again = await request(inst.app)
      .post(`${ws(agent)}/notifications/${target.id}/read`)
      .set(bearer(agent.accessToken));
    expect(again.body).toMatchObject({ unreadCount: 2, notification: { id: target.id } });

    const byTicket = await request(inst.app)
      .post(`${ws(agent)}/notifications/tickets/${a.id}/read`)
      .set(bearer(agent.accessToken));
    expect(byTicket.body).toEqual({ updated: 1, unreadCount: 1 });
    const none = await request(inst.app)
      .post(`${ws(agent)}/notifications/tickets/${a.id}/read`)
      .set(bearer(agent.accessToken));
    expect(none.body).toEqual({ updated: 0, unreadCount: 1 });

    const all = await request(inst.app)
      .post(`${ws(agent)}/notifications/read-all`)
      .set(bearer(agent.accessToken));
    expect(all.body).toEqual({ updated: 1, unreadCount: 0 });
    expect((await feed(viewer)).unreadCount).toBe(3);
  });

  it('other workspaces, API keys and strangers get nothing', async () => {
    const { owner, agent } = await team();
    const outsider = await createUser(inst);
    await createTicket(inst, owner);
    await settleFanout();
    const item = (await feed(agent)).notifications[0] as Notification;
    // A member of another workspace: the workspace is a 404, so is marking the item.
    expect(
      (
        await request(inst.app)
          .get(`${ws(owner)}/notifications`)
          .set(bearer(outsider.accessToken))
      ).status,
    ).toBe(404);
    expect(
      (
        await request(inst.app)
          .post(`${ws(owner)}/notifications/${item.id}/read`)
          .set(bearer(outsider.accessToken))
      ).status,
    ).toBe(404);
    // The outsider's own workspace does not contain the agent's notification either.
    expect(
      (
        await request(inst.app)
          .post(`${ws(outsider)}/notifications/${item.id}/read`)
          .set(bearer(outsider.accessToken))
      ).status,
    ).toBe(404);
    const key = await request(inst.app)
      .post(`${ws(owner)}/api-keys`)
      .set(bearer(owner.accessToken))
      .send({ name: 'integration', scopes: ['tickets.read'] });
    expect(key.status).toBe(201);
    const withKey = await request(inst.app)
      .get(`${ws(owner)}/notifications`)
      .set(bearer(String(key.body.secret)));
    expect(withKey.status).toBe(401);
    expect((await request(inst.app).get(`${ws(owner)}/notifications`)).status).toBe(401);
    expect((await feed(agent)).notifications[0]?.readAt).toBeNull();
  });

  it('is rate limited per member', async () => {
    const limited = startTicketingInstance(stores, {
      notifications: { listsPerMinute: 2, marksPerMinute: 1 },
    });
    try {
      const owner = await createUser(limited);
      const get = () =>
        request(limited.app)
          .get(`${ws(owner)}/notifications`)
          .set(bearer(owner.accessToken));
      expect((await get()).status).toBe(200);
      expect((await get()).status).toBe(200);
      expect((await get()).status).toBe(429);
      const mark = () =>
        request(limited.app)
          .post(`${ws(owner)}/notifications/read-all`)
          .set(bearer(owner.accessToken));
      expect((await mark()).status).toBe(200);
      expect((await mark()).status).toBe(429);
      // Another member of the same workspace has their own buckets.
      const agent = await addMember(limited, owner, owner.workspaceId, 'agent');
      const agentGet = await request(limited.app)
        .get(`${ws(agent)}/notifications`)
        .set(bearer(agent.accessToken));
      expect(agentGet.status).toBe(200);
      const agentMark = await request(limited.app)
        .post(`${ws(agent)}/notifications/read-all`)
        .set(bearer(agent.accessToken));
      expect(agentMark.status).toBe(200);
      expect((await get()).status).toBe(429);
    } finally {
      await limited.api.stop();
    }
  });

  it('disabled accounts are not recipients and do not count toward the cap', async () => {
    const { owner, agent, viewer } = await team();
    await runAsSystem('test: disable an account', () =>
      stores.db
        .updateTable('users')
        .set({ disabled_at: new Date() })
        .where('id', '=', viewer.userId)
        .execute(),
    );
    const recipients = await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
      inst.api.services.workspaces.recipients(owner.workspaceId),
    );
    expect(recipients.map((r) => r.userId)).toEqual([owner.userId, agent.userId]);
    await createTicket(inst, owner);
    await settleFanout();
    expect((await feed(agent)).unreadCount).toBe(1);
    const count = await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
      notificationModel(conn()).countDocuments({
        workspaceId: owner.workspaceId,
        userId: viewer.userId,
      }),
    );
    expect(count).toBe(0);
  });
});

describe('live delivery (recipient-only events)', () => {
  it('each member receives only their own notification and their own read receipts', async () => {
    const { owner, agent, viewer } = await team();
    const outsider = await createUser(inst);
    const [so, sa, sv, sx] = await Promise.all([
      sse(owner),
      sse(agent),
      sse(viewer),
      sse(outsider),
    ]);
    const t = await createTicket(inst, owner);
    await settleFanout();
    const created = (s: SseStream) => s.events().filter((e) => e.type === 'notification.created');
    await sa.waitFor(() => created(sa).length === 1);
    await sv.waitFor(() => created(sv).length === 1);
    const agentItem = created(sa)[0]?.data['notification'] as Notification;
    const viewerItem = created(sv)[0]?.data['notification'] as Notification;
    expect(agentItem).toMatchObject({ type: 'ticket_created', ticketId: t.id, readAt: null });
    expect(agentItem.id).not.toBe(viewerItem.id);
    expect(created(sa)[0]?.data).not.toHaveProperty('recipients');
    expect((await feed(agent)).notifications[0]?.id).toBe(agentItem.id);

    await request(inst.app)
      .post(`${ws(agent)}/notifications/${agentItem.id}/read`)
      .set(bearer(agent.accessToken))
      .expect(200);
    const reads = (s: SseStream) => s.events().filter((e) => e.type === 'notification.read');
    await sa.waitFor(() => reads(sa).length === 1);
    expect(sa.frames.find((f) => f.event === 'notification.read')?.id).toBeNull();
    expect(reads(sa)[0]?.data).toEqual({
      scope: 'one',
      id: agentItem.id,
      ticketId: t.id,
      unreadCount: 0,
    });
    // A later ticket event proves the others' streams went past those seqs without them.
    await createTicket(inst, outsider);
    await createTicket(inst, owner, { subject: 'marker' });
    await so.waitFor(() => so.events().filter((e) => e.type === 'ticket.created').length === 2);
    await sv.waitFor(() => sv.events().filter((e) => e.type === 'ticket.created').length === 2);
    expect(so.events().map((e) => e.type)).not.toContain('notification.created');
    expect(reads(sv)).toEqual([]);
    expect(created(sx)).toEqual([]);
    expect(reads(sx)).toEqual([]);
    expect(JSON.stringify(sx.frames)).not.toContain(t.id);
    // Replay after a reconnect still filters by recipient.
    const replay = await openSse(base, viewer.workspaceId, viewer.accessToken, '0');
    streams.push(replay);
    await replay.waitFor((f) => f.some((x) => x.event === 'ready' || x.event === 'reset'));
    const replayed = replay.events();
    expect(replayed.filter((e) => e.type === 'notification.read')).toEqual([]);
    expect(
      replayed
        .filter((e) => e.type === 'notification.created')
        .map((e) => (e.data['notification'] as Notification).id),
    ).toContain(viewerItem.id);
    expect(JSON.stringify(replay.frames)).not.toContain(agentItem.id);
  });

  it('read receipts take no seq: another member’s receipts never push a stream into reset', async () => {
    const { owner, agent, viewer } = await team();
    const t = await createTicket(inst, owner);
    await settleFanout();
    const sa = await sse(agent);
    const sv = await sse(viewer);
    const head = Number(sv.frames.find((f) => f.event === 'ready')?.id ?? '0');
    const scope = { workspaceId: toWorkspaceId(owner.workspaceId) };
    const countEvents = () =>
      runInTenant(scope, () =>
        eventModel(conn()).countDocuments({ workspaceId: owner.workspaceId }),
      );
    const eventsBefore = await countEvents();
    // More receipts than one reconnect may replay events.
    const n = REPLAY_LIMIT + 5;
    const now = inst.clock.now().getTime();
    await runInTenant(scope, () =>
      notificationModel(conn()).insertMany(
        Array.from({ length: n }, (_, i) => ({
          workspaceId: owner.workspaceId,
          userId: agent.userId,
          type: 'customer_reply',
          ticketId: new mongoose.Types.ObjectId(t.id),
          ticketNumber: t.number,
          subject: 'receipt',
          snippet: '',
          actorLabel: 'Casey',
          slaKind: null,
          handoverReason: null,
          sourceKey: `receipt:${String(i)}`,
          createdAt: new Date(now - i * 1000),
          readAt: null,
        })),
      ),
    );
    const ids = await runInTenant(scope, () =>
      notificationModel(conn())
        .find({ workspaceId: owner.workspaceId, userId: agent.userId, subject: 'receipt' })
        .select({ _id: 1 })
        .lean()
        .exec(),
    );
    const ctx: TenantContext = {
      workspaceId: toWorkspaceId(owner.workspaceId),
      principal: { kind: 'user', userId: agent.userId, sessionId: 'test', emailVerified: true },
      role: 'agent',
      meta: { ip: null, userAgent: null },
    };
    for (let i = 0; i < ids.length; i += 50) {
      await Promise.all(
        ids
          .slice(i, i + 50)
          .map((d) =>
            runInTenant(scope, () => inst.api.notifications.service.markRead(ctx, String(d._id))),
          ),
      );
    }
    expect(await countEvents()).toBe(eventsBefore);
    // The agent's own stream got them as off-log frames (no id: Last-Event-ID is untouched).
    await sa.waitFor((f) => f.filter((x) => x.event === 'notification.read').length >= n, 15_000);
    const receipts = sa.frames.filter((x) => x.event === 'notification.read');
    expect(receipts.every((x) => x.id === null)).toBe(true);
    expect(sv.frames.some((x) => x.event === 'notification.read')).toBe(false);
    // The viewer reconnects from where it was: a plain replay, no reset.
    const again = await openSse(base, viewer.workspaceId, viewer.accessToken, String(head));
    streams.push(again);
    await again.waitFor((f) => f.some((x) => x.event === 'ready' || x.event === 'reset'));
    expect(again.frames.map((f) => f.event)).not.toContain('reset');
    expect(again.frames.find((f) => f.event === 'ready')?.id).toBe(String(head));
  });
});

describe('retention and erasure', () => {
  it('has a 30-day TTL and trims each feed to the cap, newest kept', async () => {
    const indexes = await notificationModel(conn()).listIndexes();
    const ttl = indexes.find((i) => i.key.createdAt === 1);
    expect(ttl?.expireAfterSeconds).toBe(NOTIFICATION_RETENTION_DAYS * 86_400);
    const { owner, agent } = await team();
    const t = await createTicket(inst, owner);
    await settleFanout();
    const now = inst.clock.now().getTime();
    const insert = (from: number, to: number) =>
      runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
        notificationModel(conn()).insertMany(
          Array.from({ length: to - from }, (_, k) => {
            const i = from + k;
            return {
              _id: mongoose.Types.ObjectId.createFromTime(Math.floor(now / 1000) + i),
              workspaceId: owner.workspaceId,
              userId: agent.userId,
              type: 'customer_reply',
              ticketId: new mongoose.Types.ObjectId(t.id),
              ticketNumber: t.number,
              subject: `bulk ${String(i)}`,
              snippet: '',
              actorLabel: 'Casey',
              slaKind: null,
              handoverReason: null,
              sourceKey: `bulk:${String(i)}`,
              createdAt: new Date(now + i * 1000),
              readAt: null,
            };
          }),
        ),
      );
    const trim = () =>
      runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
        inst.api.notifications.service.trim(owner.workspaceId, [agent.userId]),
      );
    // Hysteresis: up to the cap plus the margin nothing is deleted (no work on every fan-out).
    await insert(0, NOTIFICATION_CAP_PER_USER + TRIM_MARGIN - 1);
    expect(await trim()).toBe(0);
    expect((await feed(agent, '?limit=1')).unreadCount).toBe(
      NOTIFICATION_CAP_PER_USER + TRIM_MARGIN,
    );
    // One past the margin: cut back to the cap in one bounded delete, newest kept.
    const extra = NOTIFICATION_CAP_PER_USER + TRIM_MARGIN + 5;
    await insert(NOTIFICATION_CAP_PER_USER + TRIM_MARGIN - 1, extra);
    const removed = await trim();
    expect(removed).toBe(extra + 1 - NOTIFICATION_CAP_PER_USER);
    const f = await feed(agent, '?limit=1');
    expect(f.unreadCount).toBe(NOTIFICATION_CAP_PER_USER);
    expect(f.notifications[0]?.subject).toBe(`bulk ${String(extra - 1)}`);
  });

  it('a removed member’s feed goes; a purged ticket takes its notifications and events', async () => {
    const { owner, agent, viewer } = await team();
    const leaver = await addMember(inst, owner, owner.workspaceId, 'agent');
    const t = await createTicket(inst, owner);
    const keep = await createTicket(inst, owner, { subject: 'keep' });
    await settleFanout();
    const count = (filter: Record<string, unknown>) =>
      runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
        notificationModel(conn()).countDocuments({ workspaceId: owner.workspaceId, ...filter }),
      );
    expect(await count({ userId: viewer.userId })).toBe(2);
    await request(inst.app)
      .delete(`${ws(owner)}/members/${viewer.userId}`)
      .set(bearer(owner.accessToken))
      .expect(204);
    expect(await count({ userId: viewer.userId })).toBe(0);
    // Leaving on one's own takes the feed too.
    expect(await count({ userId: leaver.userId })).toBe(2);
    await request(inst.app)
      .post(`${ws(leaver)}/leave`)
      .set(bearer(leaver.accessToken))
      .expect(204);
    expect(await count({ userId: leaver.userId })).toBe(0);

    await request(inst.app)
      .delete(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken))
      .expect(200);
    await request(inst.app)
      .delete(`${ws(owner)}/ticket-trash/${t.id}`)
      .set(bearer(owner.accessToken))
      .send({ confirmNumber: t.number })
      .expect(204);
    expect(await count({ ticketId: new mongoose.Types.ObjectId(t.id) })).toBe(0);
    expect(await count({ ticketId: new mongoose.Types.ObjectId(keep.id) })).toBe(1);
    const events = await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
      eventModel(conn()).countDocuments({
        workspaceId: owner.workspaceId,
        type: 'notification.created',
        'data.ticketId': t.id,
      }),
    );
    expect(events).toBe(0);
    expect((await feed(agent)).notifications.map((n) => n.ticketId)).toEqual([keep.id]);
  });

  it('a fan-out racing a ticket purge or a member removal never re-creates what they erased', async () => {
    const { owner, agent, viewer } = await team();
    const t = await createTicket(inst, owner);
    await settleFanout();
    const scope = { workspaceId: toWorkspaceId(owner.workspaceId) };
    const real = (w: string) => inst.api.services.workspaces.recipients(w);
    /** A job whose first members() read is followed by `meanwhile` (the racing erasure). */
    const racing = (meanwhile: () => Promise<void>) => {
      let raced = false;
      return new NotificationsService({
        connection: conn(),
        queue: inst.api.ticketing.queue,
        clock: inst.clock,
        logger: silentLogger,
        members: async (w): Promise<Recipient[]> => {
          const list = await real(w);
          if (!raced) {
            raced = true;
            await meanwhile();
          }
          return list;
        },
      });
    };
    const payload = (seq: number): FanoutPayload => ({
      kind: 'customer_reply',
      ticketId: t.id,
      seq,
      at: inst.clock.now().toISOString(),
      actorType: 'system',
      actorId: null,
      preview: 'a secret detail',
      slaKind: null,
      handoverReason: null,
      assigneeId: null,
    });
    const bySource = (seq: number) =>
      runInTenant(scope, () =>
        notificationModel(conn())
          .find({ workspaceId: owner.workspaceId, sourceKey: `seq:${String(seq)}` })
          .lean()
          .exec(),
      );

    // Removal between the members read and the write: the removed member's item is withdrawn.
    const removal = racing(async () => {
      await request(inst.app)
        .delete(`${ws(owner)}/members/${viewer.userId}`)
        .set(bearer(owner.accessToken))
        .expect(204);
    });
    expect(
      await runInTenant(scope, () => removal.fanout(owner.workspaceId, payload(920_001))),
    ).toBe(2);
    expect((await bySource(920_001)).map((d) => d.userId).sort()).toEqual(
      [owner.userId, agent.userId].sort(),
    );

    // Purge between the first ticket read and the transaction: nothing is written at all.
    const purge = racing(async () => {
      await request(inst.app)
        .delete(`${ws(owner)}/tickets/${t.id}`)
        .set(bearer(owner.accessToken))
        .expect(200);
      await request(inst.app)
        .delete(`${ws(owner)}/ticket-trash/${t.id}`)
        .set(bearer(owner.accessToken))
        .send({ confirmNumber: t.number })
        .expect(204);
    });
    expect(await runInTenant(scope, () => purge.fanout(owner.workspaceId, payload(920_002)))).toBe(
      0,
    );
    expect(await bySource(920_002)).toEqual([]);
    const leftovers = await runInTenant(scope, () =>
      notificationModel(conn()).countDocuments({
        workspaceId: owner.workspaceId,
        ticketId: new mongoose.Types.ObjectId(t.id),
      }),
    );
    expect(leftovers).toBe(0);
  });

  it('account deletion and workspace purge erase the feeds', async () => {
    const { owner, agent } = await team();
    await createTicket(inst, owner);
    await createTicket(inst, agent);
    await settleFanout();
    const total = (filter: Record<string, unknown>) =>
      runAsSystem('test: count notifications', () =>
        notificationModel(conn()).countDocuments(filter),
      );
    expect(await total({ userId: agent.userId })).toBe(1);
    const del = await request(inst.app)
      .delete(`${API}/auth/me`)
      .set(bearer(agent.accessToken))
      .send({ confirmEmail: agent.email, password: PASSWORD });
    expect(del.status).toBe(204);
    expect(await total({ userId: agent.userId })).toBe(0);
    // The owner's (the agent's ticket) and the viewer's (both tickets) stay.
    expect(await total({ workspaceId: owner.workspaceId })).toBe(3);
    await purgeWorkspace(conn(), stores.db, owner.workspaceId);
    expect(await total({ workspaceId: owner.workspaceId })).toBe(0);
  });
});
