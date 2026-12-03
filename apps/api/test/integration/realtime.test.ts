/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChangeStreamLike, WatchFn } from '../../src/infra/mongo/event-stream.js';
import { allocateSequence, eventModel } from '../../src/infra/mongo/outbox.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import {
  addMember,
  API,
  bearer,
  createUser,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
} from '../helpers/api-harness.js';
import {
  createChannel,
  createTicket,
  listen,
  openSse,
  startTicketingInstance,
  type SseStream,
  type TicketingInstance,
} from '../helpers/ticketing.js';

let stores: Stores;
let inst: TicketingInstance;
let server: Server;
let base: string;
const streams: SseStream[] = [];

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    ticketing: {
      config: {
        sse: { heartbeatMs: 200, maxPerUser: 5, maxPerWorkspace: 500, maxPerInstance: 2_000 },
      },
    },
  });
  ({ server, base } = await listen(inst));
});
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

async function sse(wsId: string, token: string | null, lastEventId?: string | null) {
  const s = await openSse(base, wsId, token, lastEventId);
  streams.push(s);
  return s;
}
const ready = (s: SseStream) =>
  s.waitFor((f) => f.some((x) => x.event === 'ready' || x.event === 'reset'));
const typesOf = (s: SseStream) => s.events().map((e) => e.type);

describe('SSE stream (ADR-0008)', () => {
  it('requires a bearer token; validates Last-Event-ID; is 404 for other workspaces', async () => {
    const owner = await createUser(inst);
    const other = await createUser(inst);
    expect((await sse(owner.workspaceId, null)).status).toBe(401);
    const bad = await sse(owner.workspaceId, owner.accessToken, 'abc');
    expect(bad.status).toBe(400);
    expect((await sse(other.workspaceId, owner.accessToken)).status).toBe(404);
  });

  it('streams committed changes with ids, sends ready + heartbeats, and filters events by role', async () => {
    const owner = await createUser(inst);
    const viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
    const s = await sse(owner.workspaceId, owner.accessToken);
    const v = await sse(owner.workspaceId, viewer.accessToken);
    expect(s.status).toBe(200);
    await Promise.all([ready(s), ready(v)]);
    expect(s.frames[0]).toMatchObject({ event: 'ready' });
    const t = await createTicket(inst, owner);
    await createChannel(inst, owner);
    await s.waitFor(() => typesOf(s).includes('channel.changed'));
    expect(typesOf(s)).toEqual(['ticket.created', 'message.created', 'channel.changed']);
    const created = s.events()[0];
    expect((created?.data['ticket'] as { id: string }).id).toBe(t.id);
    // Viewers lack channels.manage: they receive ticket events but never channel events.
    // The viewer is also told about each new ticket in their own feed (ADR-0024); the owner
    // created them and is never notified about their own action.
    const ticketTypes = (x: SseStream) => typesOf(x).filter((t) => !t.startsWith('notification.'));
    await v.waitFor(() => ticketTypes(v).length >= 2);
    await createTicket(inst, owner);
    await v.waitFor(() => ticketTypes(v).length >= 4);
    expect(ticketTypes(v)).toEqual([
      'ticket.created',
      'message.created',
      'ticket.created',
      'message.created',
    ]);
    await v.waitFor(() => typesOf(v).filter((t) => t === 'notification.created').length === 2);
    expect(typesOf(s)).not.toContain('notification.created');
    const ids = s.frames.filter((f) => f.event !== 'ready').map((f) => Number(f.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    await s.waitFor(() => s.comments.includes('hb'), 2_000);
  });

  it('replays exactly the missed events after a reconnect with Last-Event-ID, then continues live', async () => {
    const owner = await createUser(inst);
    const a = await sse(owner.workspaceId, owner.accessToken);
    await ready(a);
    await createTicket(inst, owner);
    await a.waitFor(() => a.events().length === 2);
    const last = a.lastId();
    a.close();
    const t2 = await createTicket(inst, owner);
    await request(inst.app)
      .patch(`${API}/workspaces/${owner.workspaceId}/tickets/${t2.id}`)
      .set(bearer(owner.accessToken))
      .send({ priority: 'high' });
    const b = await sse(owner.workspaceId, owner.accessToken, last);
    await b.waitFor(() => b.events().length >= 3);
    expect(b.events().map((e) => e.seq)).toEqual([
      Number(last) + 1,
      Number(last) + 2,
      Number(last) + 3,
    ]);
    expect(typesOf(b)).toEqual(['ticket.created', 'message.created', 'ticket.updated']);
    await createTicket(inst, owner);
    await b.waitFor(() => b.events().length >= 5);
    const seqs = b.events().map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => Number(last) + 1 + i));
  });

  it('sends reset when Last-Event-ID is beyond retention or ahead of the head', async () => {
    const owner = await createUser(inst);
    await createTicket(inst, owner);
    await createTicket(inst, owner);
    // Simulate the 24 h TTL removing the oldest events.
    await runAsSystem('test: expire events', () =>
      eventModel(stores.mongo.connection).deleteMany({ workspaceId: owner.workspaceId, seq: 1 }),
    );
    const old = await sse(owner.workspaceId, owner.accessToken, '0');
    await ready(old);
    expect(old.frames[0]).toMatchObject({ event: 'reset', id: '4' });
    expect(JSON.parse(old.frames[0]?.data ?? '{}')).toEqual({ reason: 'retention', headSeq: 4 });
    const ahead = await sse(owner.workspaceId, owner.accessToken, '999');
    await ready(ahead);
    expect(JSON.parse(ahead.frames[0]?.data ?? '{}')).toEqual({
      reason: 'ahead_of_head',
      headSeq: 4,
    });
  });

  it('never delivers another workspace’s events (XT)', async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const sa = await sse(a.workspaceId, a.accessToken);
    const sb = await sse(b.workspaceId, b.accessToken);
    await Promise.all([ready(sa), ready(sb)]);
    await createTicket(inst, a);
    await sa.waitFor(() => sa.events().length === 2);
    await createTicket(inst, b, { subject: 'B only' });
    await sb.waitFor(() => sb.events().length === 2);
    expect(JSON.stringify(sb.events())).not.toContain('Order arrived damaged');
    expect(JSON.stringify(sa.events())).not.toContain('B only');
  });

  it('caps streams per user (6th is 503) and frees the slot when a stream closes', async () => {
    const owner = await createUser(inst);
    const open: SseStream[] = [];
    for (let i = 0; i < 5; i++) open.push(await sse(owner.workspaceId, owner.accessToken));
    await Promise.all(open.map(ready));
    const sixth = await sse(owner.workspaceId, owner.accessToken);
    expect(sixth.status).toBe(503);
    expect(JSON.parse(sixth.body).error.code).toBe('SERVICE_UNAVAILABLE');
    open[0]?.close();
    await eventuallyTrue(() => inst.api.ticketing.hub.countFor(owner.userId) === 4);
    expect((await sse(owner.workspaceId, owner.accessToken)).status).toBe(200);
  });

  it('keeps per-workspace order for many concurrent clients under concurrent writes', async () => {
    const owner = await createUser(inst);
    const many = startTicketingInstance(stores, {
      clock: inst.clock,
      ticketing: {
        config: {
          sse: {
            heartbeatMs: 25_000,
            maxPerUser: 100,
            maxPerWorkspace: 500,
            maxPerInstance: 2_000,
          },
        },
      },
    });
    const { server: s2, base: base2 } = await listen(many);
    try {
      const clients = await Promise.all(
        Array.from({ length: 30 }, () => openSse(base2, owner.workspaceId, owner.accessToken)),
      );
      streams.push(...clients);
      await Promise.all(clients.map(ready));
      const N = 12;
      await Promise.all(Array.from({ length: N }, () => createTicket(many, owner)));
      for (const c of clients) await c.waitFor(() => c.events().length === N * 2, 15_000);
      const reference = clients[0]?.events().map((e) => e.seq) ?? [];
      const first = reference[0] ?? 0;
      expect(reference).toEqual(reference.map((_, i) => first + i)); // contiguous, ascending
      for (const c of clients) expect(c.events().map((e) => e.seq)).toEqual(reference);
      const numbers = new Set(
        clients[0]
          ?.events()
          .filter((e) => e.type === 'ticket.created')
          .map((e) => (e.data['ticket'] as { number: number }).number),
      );
      expect(numbers.size).toBe(N);
    } finally {
      await many.api.stop();
      await new Promise((r) => s2.close(r));
    }
  });

  it('closes a removed member’s stream on every instance (system event)', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const other = startTicketingInstance(stores, { clock: inst.clock });
    const { server: s2, base: base2 } = await listen(other);
    try {
      const remote = await openSse(base2, owner.workspaceId, agent.accessToken);
      streams.push(remote);
      await ready(remote);
      const del = await request(inst.app)
        .delete(`${API}/workspaces/${owner.workspaceId}/members/${agent.userId}`)
        .set(bearer(owner.accessToken));
      expect(del.status).toBe(204);
      await remote.waitFor(() => remote.isClosed(), 5_000);
      expect((await openSse(base2, owner.workspaceId, agent.accessToken)).status).toBe(404);
    } finally {
      await other.api.stop();
      await new Promise((r) => s2.close(r));
    }
  });

  it('change-stream resume failure closes local streams; clients replay without gaps', async () => {
    const owner = await createUser(inst);
    let calls = 0;
    let current: ChangeStreamLike | undefined;
    const real = (
      pipeline: Record<string, unknown>[],
      options: Parameters<WatchFn>[1],
    ): ChangeStreamLike => {
      calls++;
      const db = stores.mongo.connection.db;
      if (!db) throw new Error('not connected');
      if (calls === 2 && options.startAfter) throw new Error('ChangeStreamHistoryLost (simulated)');
      current = db.collection('events').watch(pipeline, options);
      return current;
    };
    const faulty = startTicketingInstance(stores, {
      clock: inst.clock,
      ticketing: { watch: real },
    });
    const { server: s2, base: base2 } = await listen(faulty);
    try {
      const s = await openSse(base2, owner.workspaceId, owner.accessToken);
      streams.push(s);
      await ready(s);
      await createTicket(inst, owner);
      await s.waitFor(() => s.events().length === 2);
      const last = s.lastId();
      // Break the stream: the resume attempt fails, so local SSE streams must be closed.
      (current as unknown as { emit: (e: string, err: Error) => void }).emit(
        'error',
        Object.assign(new Error('simulated network failure'), { code: 6 }),
      );
      await s.waitFor(() => s.isClosed(), 5_000);
      await createTicket(inst, owner); // committed while the client was away
      const again = await openSse(base2, owner.workspaceId, owner.accessToken, last);
      streams.push(again);
      await again.waitFor(() => again.events().length >= 2, 8_000);
      expect(again.events().map((e) => e.seq)).toEqual([Number(last) + 1, Number(last) + 2]);
      // The instance reopened a fresh stream: live delivery works again.
      await createTicket(inst, owner);
      await again.waitFor(() => again.events().length >= 4, 8_000);
    } finally {
      await faulty.api.stop();
      await new Promise((r) => s2.close(r));
    }
  });

  it('interleaved concurrent transactions in one workspace commit in seq order (replay is complete)', async () => {
    const owner = await createUser(inst);
    const tickets = await Promise.all(Array.from({ length: 4 }, () => createTicket(inst, owner)));
    const results = await Promise.all(
      tickets.flatMap((t) => [
        request(inst.app)
          .patch(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}`)
          .set(bearer(owner.accessToken))
          .send({ priority: 'high' }),
        request(inst.app)
          .post(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}/notes`)
          .set(bearer(owner.accessToken))
          .send({ text: 'n' }),
      ]),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201, 201, 201, 201]);
    const replay = await sse(owner.workspaceId, owner.accessToken, '0');
    await replay.waitFor(() => replay.frames.some((f) => f.event === 'ready'));
    const seqs = replay.events().map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(seqs).toHaveLength(4 * 2 + 4 + 4);
  });
});

async function eventuallyTrue(fn: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('SSE hardening (Phase 3 review H3, L7)', () => {
  it('events carry compact message summaries, never bodies', async () => {
    const owner = await createUser(inst);
    const s = await sse(owner.workspaceId, owner.accessToken);
    await ready(s);
    await createTicket(inst, owner, { text: 'x'.repeat(40_000) });
    await s.waitFor(() => s.events().length === 2);
    const message = s.events()[1]?.data['message'] as Record<string, unknown>;
    expect(Object.keys(message).sort()).toEqual(
      [
        'attachmentCount',
        'authorId',
        'authorType',
        'createdAt',
        'delivery',
        'direction',
        'id',
        'preview',
        'ticketId',
      ].sort(),
    );
    expect(String(message['preview']).length).toBe(280);
    expect(s.frames.every((f) => f.data.length < 4_096)).toBe(true);
  });

  it('streams replay in bounded batches: paused reconnects do not load the backlog', async () => {
    const owner = await createUser(inst);
    const ws = toWorkspaceId(owner.workspaceId);
    const N = 300;
    const big = 'y'.repeat(200 * 1024); // legacy-sized payloads, larger than anything emitted today
    await runInTenant({ workspaceId: ws }, async () => {
      const first = await allocateSequence(stores.mongo.connection, 'events', N);
      const docs = Array.from({ length: N }, (_, i) => ({
        workspaceId: owner.workspaceId,
        seq: first + i,
        type: 'ticket.updated' as const,
        data: { blob: big },
        actor: { type: 'system' as const, id: null },
        createdAt: new Date(),
      }));
      for (let i = 0; i < N; i += 50) {
        await eventModel(stores.mongo.connection).insertMany(docs.slice(i, i + 50));
      }
    });
    const before = process.memoryUsage();
    const paused = await Promise.all(
      Array.from({ length: 5 }, () => {
        const c = new AbortController();
        return fetch(`${base}${API}/workspaces/${owner.workspaceId}/events`, {
          headers: { Authorization: `Bearer ${owner.accessToken}`, 'Last-Event-ID': '0' },
          signal: c.signal,
        }).then((res) => ({ res, c }));
      }),
    );
    await new Promise((r) => setTimeout(r, 2_000));
    const after = process.memoryUsage();
    const grown = after.rss + after.external - (before.rss + before.external);
    // The old implementation held 5 x 60 MB here; batches + byte cap keep it to a few MB each.
    expect(grown).toBeLessThan(120 * 1024 * 1024);
    for (const p of paused) p.c.abort();
    // A reading client gets at most the byte cap, then `reset` (replay_limit).
    const reader = await sse(owner.workspaceId, owner.accessToken, '0');
    await reader.waitFor((f) => f.some((x) => x.event === 'reset'), 15_000);
    const reset = reader.frames.find((f) => f.event === 'reset');
    expect(JSON.parse(reset?.data ?? '{}')).toMatchObject({ reason: 'replay_limit' });
    expect(reader.events().length).toBeLessThan(20);
  });

  it('a demoted member keeps the stream but loses events above the new role', async () => {
    const owner = await createUser(inst);
    const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
    const s = await sse(owner.workspaceId, admin.accessToken);
    await ready(s);
    await createChannel(inst, owner);
    await s.waitFor(() => typesOf(s).includes('channel.changed'));
    const demote = await request(inst.app)
      .patch(`${API}/workspaces/${owner.workspaceId}/members/${admin.userId}`)
      .set(bearer(owner.accessToken))
      .send({ role: 'agent' });
    expect(demote.status).toBe(200);
    await new Promise((r) => setTimeout(r, 500));
    await createChannel(inst, owner);
    await createTicket(inst, owner);
    await s.waitFor(() => typesOf(s).includes('ticket.created'));
    expect(typesOf(s).filter((t) => t === 'channel.changed')).toHaveLength(1);
    expect(s.isClosed()).toBe(false);
  });
});
