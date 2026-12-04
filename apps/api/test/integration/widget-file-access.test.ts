/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  API,
  bearer,
  createUser,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { holdQuotaWindow } from '../helpers/quota-window.js';
import { startTicketingInstance, type TicketingInstance } from '../helpers/ticketing.js';

/**
 * Visitor access to files (ADR-0023), beyond the basics in attachments.test.ts: the read
 * allowances (per visitor, per client prefix per 10 minutes and per day, per workspace; refused
 * ids are charged too), the thread of a conversation that is no longer live, files of tickets
 * merged into a visitor's conversation, and each check of the file route on its own.
 */

const SHOP = 'https://shop.example';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(120, 0x41),
]);

let stores: Stores;
let inst: TicketingInstance;
let tight: TicketingInstance;
let ipSeq = 0;
/** A fresh client address per call unless one is given (prefix limits are per address). */
const nextIp = () => `192.0.2.${String((++ipSeq % 250) + 1)}`;
/** An address of its own for this run (10-minute windows outlive a quick re-run). */
const fixedIp = () =>
  `198.18.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250) + 1)}`;

const db = () => {
  const d = stores.mongo.connection.db;
  if (!d) throw new Error('no db');
  return d;
};
const oid = (id: string) => new mongoose.Types.ObjectId(id);
const wsPath = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;
const w = (path: string) => `${API}/widget${path}`;

/** Widget helpers bound to one API instance. */
function widgetClient(app: TicketingInstance['app']) {
  const site = async (u: TestUser): Promise<string> => {
    const res = await request(app)
      .patch(`${wsPath(u)}/widget`)
      .set(bearer(u.accessToken))
      .send({ enabled: true, allowedOrigins: [SHOP] });
    expect(res.status, res.text).toBe(200);
    return res.body.publicKey as string;
  };
  const session = async (key: string): Promise<string> => {
    const res = await request(app)
      .post(w('/sessions'))
      .set('Origin', SHOP)
      .set('X-Forwarded-For', nextIp())
      .send({ key });
    expect(res.status, res.text).toBe(201);
    return res.body.token as string;
  };
  /** Uploads a PNG; returns the message id, file id and the conversation (ticket) id. */
  const upload = async (token: string, name = 'shot.png') => {
    const res = await request(app)
      .post(w('/attachments'))
      .set('Authorization', `Bearer ${token}`)
      .set('Origin', SHOP)
      .set('X-Forwarded-For', nextIp())
      .attach('file', PNG, { filename: name, contentType: 'image/png' });
    expect(res.status, res.text).toBe(201);
    return {
      messageId: res.body.message.id as string,
      fileId: (res.body.message.attachments[0] as { id: string }).id,
      ticketId: res.body.conversation.id as string,
    };
  };
  const read = (token: string, messageId: string, fileId: string, ip = nextIp()) =>
    request(app)
      .get(w(`/messages/${messageId}/attachments/${fileId}`))
      .set('Authorization', `Bearer ${token}`)
      .set('Origin', SHOP)
      .set('X-Forwarded-For', ip)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          cb(null, Buffer.concat(chunks));
        });
      });
  const thread = (token: string, path = '/conversation') =>
    request(app).get(w(path)).set('Authorization', `Bearer ${token}`).set('Origin', SHOP);
  return { site, session, upload, read, thread };
}

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, { trustProxy: true });
  // Small read allowances; the per-prefix day cap is below the 10-minute one so each limit can
  // be seen on its own (the 10-minute key spans workspaces, the day key is per workspace).
  tight = startTicketingInstance(stores, {
    trustProxy: true,
    widget: {
      limits: {
        attachmentReadsPerVisitorTenMinutes: 3,
        attachmentReadsPerIpTenMinutes: 6,
        attachmentReadsPerPrefixDay: 4,
        attachmentReadsPerWorkspaceDay: 8,
      },
    },
  });
  await inst.api.init();
  await tight.api.init();
  await resetDatabase(stores.db);
}, 120_000);

afterAll(async () => {
  await tight.api.stop();
  await inst.api.stop();
  await stopStores(stores);
});

describe('visitor file reads are limited', () => {
  const c = () => widgetClient(tight.app);
  // Each count stays in one quota window, whenever the test happens to run.
  let release: () => void = () => undefined;
  beforeEach(() => {
    release = holdQuotaWindow();
  });
  afterEach(() => {
    release();
  });

  it('per visitor: the 4th read in 10 minutes is refused, whatever the address', async () => {
    const key = await c().site(await createUser(tight));
    const token = await c().session(key);
    const f = await c().upload(token);
    for (let i = 0; i < 3; i++)
      expect((await c().read(token, f.messageId, f.fileId)).status).toBe(200);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(429);
  });

  it('parallel reads never pass the limit: 3 of 12 at once are served', async () => {
    const key = await c().site(await createUser(tight));
    const token = await c().session(key);
    const f = await c().upload(token);
    const statuses = await Promise.all(
      Array.from({ length: 12 }, async () => (await c().read(token, f.messageId, f.fileId)).status),
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(9);
    // The refused reads took nothing and gave nothing back: the window stays full.
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(429);
  });

  it('a refused id (404) is charged like a read', async () => {
    const key = await c().site(await createUser(tight));
    const token = await c().session(key);
    const f = await c().upload(token);
    const unknown = 'f'.repeat(24);
    expect((await c().read(token, f.messageId, unknown)).status).toBe(404);
    expect((await c().read(token, f.messageId, unknown)).status).toBe(404);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(200);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(429);
  });

  it('per client prefix per day on one site: new visitor tokens do not reset it', async () => {
    const key = await c().site(await createUser(tight));
    const ip = fixedIp();
    const reads: number[] = [];
    for (let v = 0; v < 3; v++) {
      const token = await c().session(key);
      const f = await c().upload(token);
      for (let i = 0; i < 2; i++)
        reads.push((await c().read(token, f.messageId, f.fileId, ip)).status);
    }
    expect(reads).toEqual([200, 200, 200, 200, 429, 429]);
  });

  it('per client prefix per 10 minutes, across sites', async () => {
    const ip = fixedIp();
    const statuses: number[] = [];
    for (const n of [4, 3]) {
      const key = await c().site(await createUser(tight));
      for (let i = 0; i < n; i++) {
        // A new visitor for each read: only the address is shared.
        const token = await c().session(key);
        const f = await c().upload(token);
        statuses.push((await c().read(token, f.messageId, f.fileId, ip)).status);
      }
    }
    // 4 on the first site (its day cap), 2 more on the second, then the 10-minute cap.
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429]);
  });

  it('per workspace per day, across visitors and addresses', async () => {
    const key = await c().site(await createUser(tight));
    const statuses: number[] = [];
    for (let v = 0; v < 5; v++) {
      const token = await c().session(key);
      const f = await c().upload(token);
      for (let i = 0; i < 2; i++)
        statuses.push((await c().read(token, f.messageId, f.fileId)).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(8);
    expect(statuses.slice(8)).toEqual([429, 429]);
  });
});

describe('a conversation that is no longer live', () => {
  const c = () => widgetClient(inst.app);

  it('a trashed conversation lists no messages for its visitor; restoring brings them back', async () => {
    const u = await createUser(inst);
    const token = await c().session(await c().site(u));
    const f = await c().upload(token);
    expect((await c().thread(token, '/messages')).body.messages).toHaveLength(1);
    // Trashed while the visitor is still linked to it (the delete detaches visitors in a
    // callback after the commit; this is the state in between, or any path without it).
    await db()
      .collection('tickets')
      .updateOne({ _id: oid(f.ticketId) }, { $set: { deletedAt: new Date() } });
    const listed = await c().thread(token, '/messages');
    expect(listed.status).toBe(200);
    expect(listed.body.messages).toEqual([]);
    expect((await c().thread(token)).body).toEqual({ conversation: null, messages: [] });
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(404);
    await db()
      .collection('tickets')
      .updateOne({ _id: oid(f.ticketId) }, { $set: { deletedAt: null } });
    expect((await c().thread(token, '/messages')).body.messages).toHaveLength(1);
  });

  it('deleted through the API and restored: the thread and its files come back', async () => {
    const u = await createUser(inst);
    const token = await c().session(await c().site(u));
    const f = await c().upload(token);
    const del = await request(inst.app)
      .delete(`${wsPath(u)}/tickets/${f.ticketId}`)
      .set(bearer(u.accessToken));
    expect(del.status, del.text).toBe(200);
    expect((await c().thread(token, '/messages')).body.messages).toEqual([]);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(404);
    const restored = await request(inst.app)
      .post(`${wsPath(u)}/ticket-trash/${f.ticketId}/restore`)
      .set(bearer(u.accessToken));
    expect(restored.status, restored.text).toBe(200);
    expect((await c().thread(token, '/messages')).body.messages).toHaveLength(1);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(200);
  });

  it('a closed conversation keeps its thread and files for its visitor', async () => {
    const u = await createUser(inst);
    const token = await c().session(await c().site(u));
    const f = await c().upload(token);
    const closed = await request(inst.app)
      .patch(`${wsPath(u)}/tickets/${f.ticketId}`)
      .set(bearer(u.accessToken))
      .send({ status: 'closed' });
    expect(closed.status, closed.text).toBe(200);
    expect((await c().thread(token)).body.conversation.status).toBe('closed');
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(200);
  });
});

describe('merged conversations (ADR-0023)', () => {
  const c = () => widgetClient(inst.app);

  async function mergeInto(u: TestUser, targetId: string, sourceId: string) {
    const res = await request(inst.app)
      .post(`${wsPath(u)}/tickets/${targetId}/merge`)
      .set(bearer(u.accessToken))
      .send({ sourceTicketIds: [sourceId] });
    expect(res.status, res.text).toBe(200);
  }

  it("another customer's files merged into a visitor's conversation are listed without a download id and never served", async () => {
    const u = await createUser(inst);
    const key = await c().site(u);
    const mine = await c().session(key);
    const own = await c().upload(mine, 'mine.png');
    const theirs = await c().session(key);
    const other = await c().upload(theirs, 'their-invoice.png');
    await mergeInto(u, own.ticketId, other.ticketId);

    const thread = (await c().thread(mine)).body.messages as {
      id: string;
      attachments: { id: string | null; name: string; previewable: boolean }[];
    }[];
    const merged = thread.find((m) => m.id === other.messageId);
    expect(merged?.attachments).toEqual([
      expect.objectContaining({ id: null, name: 'their-invoice.png', previewable: false }),
    ]);
    expect((await c().read(mine, other.messageId, other.fileId)).status).toBe(404);
    // The visitor's own files are untouched by the merge.
    expect(thread.find((m) => m.id === own.messageId)?.attachments[0]?.id).toBe(own.fileId);
    expect((await c().read(mine, own.messageId, own.fileId)).status).toBe(200);
    // The merged-away visitor's conversation is closed and its files moved: nothing for them.
    expect((await c().read(theirs, other.messageId, other.fileId)).status).toBe(404);
  });

  it("files of the same customer's merged conversation stay readable", async () => {
    const u = await createUser(inst);
    const key = await c().site(u);
    const mine = await c().session(key);
    const own = await c().upload(mine);
    const earlier = await c().session(key);
    const before = await c().upload(earlier, 'earlier.png');
    // The same customer (as a verified identity would make them): copy the customer over.
    const target = await db()
      .collection('tickets')
      .findOne({ _id: oid(own.ticketId) });
    await db()
      .collection('tickets')
      .updateOne({ _id: oid(before.ticketId) }, { $set: { customer: target?.['customer'] } });
    await mergeInto(u, own.ticketId, before.ticketId);
    const thread = (await c().thread(mine)).body.messages as {
      id: string;
      attachments: { id: string | null }[];
    }[];
    expect(thread.find((m) => m.id === before.messageId)?.attachments[0]?.id).toBe(before.fileId);
    expect((await c().read(mine, before.messageId, before.fileId)).status).toBe(200);
  });
});

describe('each check of the visitor file route', () => {
  const c = () => widgetClient(inst.app);

  it("own message, another conversation's file: refused by the message's list of files", async () => {
    const u = await createUser(inst);
    const key = await c().site(u);
    const a = await c().session(key);
    const mine = await c().upload(a);
    const b = await c().session(key);
    const theirs = await c().upload(b);
    expect((await c().read(a, mine.messageId, theirs.fileId)).status).toBe(404);
    // Listed on the visitor's message (forged list), but the stored file names another message.
    await db()
      .collection<{ attachments: Record<string, unknown>[] }>('messages')
      .updateOne(
        { _id: oid(mine.messageId) },
        {
          $push: {
            attachments: {
              name: 'x.png',
              size: 1,
              contentType: 'image/png',
              sha256: null,
              fileId: oid(theirs.fileId),
              note: null,
            },
          },
        },
      );
    expect((await c().read(a, mine.messageId, theirs.fileId)).status).toBe(404);
    // The visitor's own file, no longer listed on its message: the list check alone refuses it.
    await db()
      .collection('messages')
      .updateOne({ _id: oid(mine.messageId) }, { $set: { attachments: [] } });
    expect((await c().read(a, mine.messageId, mine.fileId)).status).toBe(404);
  });

  it('a conversation that is not on the widget channel serves nothing', async () => {
    const u = await createUser(inst);
    const token = await c().session(await c().site(u));
    const f = await c().upload(token);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(200);
    await db()
      .collection('tickets')
      .updateOne({ _id: oid(f.ticketId) }, { $set: { channel: 'email' } });
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(404);
  });

  it('a visitor merged away from their conversation reads none of its files', async () => {
    const u = await createUser(inst);
    const key = await c().site(u);
    const target = await c().upload(await c().session(key));
    const token = await c().session(key);
    const f = await c().upload(token);
    const res = await request(inst.app)
      .post(`${wsPath(u)}/tickets/${target.ticketId}/merge`)
      .set(bearer(u.accessToken))
      .send({ sourceTicketIds: [f.ticketId] });
    expect(res.status, res.text).toBe(200);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(404);
  });

  it('a rotated publishable key or a disabled widget ends file access (401)', async () => {
    const u = await createUser(inst);
    const token = await c().session(await c().site(u));
    const f = await c().upload(token);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(200);
    const rotated = await request(inst.app)
      .post(`${wsPath(u)}/widget/key/rotate`)
      .set(bearer(u.accessToken));
    expect(rotated.status).toBe(200);
    expect((await c().read(token, f.messageId, f.fileId)).status).toBe(401);

    const next = await c().session(rotated.body.publicKey as string);
    const g = await c().upload(next);
    expect((await c().read(next, g.messageId, g.fileId)).status).toBe(200);
    await request(inst.app)
      .patch(`${wsPath(u)}/widget`)
      .set(bearer(u.accessToken))
      .send({ enabled: false });
    expect((await c().read(next, g.messageId, g.fileId)).status).toBe(401);
  });
});
