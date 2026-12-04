/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { ATTACHMENT_LIMITS, ticketDetailResponseSchema, type Attachment } from '@resolve/shared';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoQuotaStore } from '../../src/infra/mongo/quota-store.js';
import { ATTACHMENT_BUCKET, AttachmentStore } from '../../src/infra/storage/attachment-store.js';
import { kbUploadsInFlight } from '../../src/modules/kb/upload.js';
import { registerStorageQuota, StorageQuota } from '../../src/infra/storage/storage-quota.js';
import { toWorkspaceId } from '../../src/infra/tenancy/context.js';
import {
  API,
  addMember,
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
  listen,
  startTicketingInstance,
  type CreatedChannel,
  type TicketingInstance,
} from '../helpers/ticketing.js';
import { holdQuotaWindow } from '../helpers/quota-window.js';

/**
 * Attachment content (ADR-0022): small PNG/JPEG/WebP/PDF files from inbound mail and the chat
 * widget are stored in GridFS, verified by their bytes, charged to the storage quotas, served as
 * sandboxed tenant-checked downloads and purged with their ticket.
 */

const MIB = 1024 * 1024;
const SHOP = 'https://shop.example';
let stores: Stores;
let inst: TicketingInstance;
let owner: TestUser;
let agent: TestUser;
let viewer: TestUser;
let outsider: TestUser;
let channel: CreatedChannel;
let seq = 0;
let ipCounter = 0;
const nextIp = () => `203.0.113.${String((++ipCounter % 250) + 1)}`;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Bytes that start like the given type, padded to `size`. */
function file(kind: 'png' | 'jpeg' | 'webp' | 'pdf' | 'html', size = 64): Buffer {
  const head =
    kind === 'png'
      ? Buffer.from(PNG_MAGIC)
      : kind === 'jpeg'
        ? Buffer.from([0xff, 0xd8, 0xff, 0xe0])
        : kind === 'webp'
          ? Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')])
          : kind === 'pdf'
            ? Buffer.from('%PDF-1.7\n')
            : Buffer.from('<html><script>alert(document.cookie)</script></html>');
  const body = Buffer.alloc(Math.max(0, size - head.length), 0x41 + (++seq % 20));
  return Buffer.concat([head, body]).subarray(0, Math.max(size, head.length));
}

/** A PNG whose header says `w` x `h` pixels (the body is filler; only the header is read). */
function pngOfSize(w: number, h: number): Buffer {
  const head = Buffer.alloc(33);
  Buffer.from(PNG_MAGIC).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(w, 16);
  head.writeUInt32BE(h, 20);
  return Buffer.concat([head, Buffer.alloc(200, 0x41)]);
}

const pm = (name: string, contentType: string, data: Buffer) => ({
  Name: name,
  ContentType: contentType,
  Content: data.toString('base64'),
  ContentLength: data.length,
});

function mail(attachments: ReturnType<typeof pm>[], c = channel) {
  return request(inst.app)
    .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
    .set(
      'Authorization',
      `Basic ${Buffer.from(`${c.basicAuth?.username ?? ''}:${c.basicAuth?.password ?? ''}`).toString('base64')}`,
    )
    .send({
      MessageID: `pm-att-${String(++seq)}`,
      FromFull: { Email: `cust${String(seq)}@example.com`, Name: 'Cust' },
      ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
      Subject: `Files ${String(seq)}`,
      TextBody: 'See attached.',
      Headers: [
        { Name: 'Message-ID', Value: `<att${String(seq)}.${String(Date.now())}@example.com>` },
      ],
      Attachments: attachments,
    });
}

const wsPath = (u: TestUser, workspaceId = u.workspaceId) => `${API}/workspaces/${workspaceId}`;

/** The newest ticket of the workspace with its first message. */
async function latest(u: TestUser) {
  const list = await request(inst.app)
    .get(`${wsPath(u)}/tickets?limit=1&sort=number&order=desc`)
    .set(bearer(u.accessToken));
  expect(list.status).toBe(200);
  const id = list.body.tickets[0].id as string;
  const detail = ticketDetailResponseSchema.parse(
    (
      await request(inst.app)
        .get(`${wsPath(u)}/tickets/${id}`)
        .set(bearer(u.accessToken))
    ).body,
  );
  const message = detail.messages[0];
  if (!message) throw new Error('no message');
  return { ticket: detail.ticket, message };
}

const download = (
  u: TestUser,
  ref: { ticketId: string; messageId: string; attachmentId: string },
  query = '',
  workspaceId = u.workspaceId,
) =>
  request(inst.app)
    .get(
      `${wsPath(u, workspaceId)}/tickets/${ref.ticketId}/messages/${ref.messageId}/attachments/${ref.attachmentId}${query}`,
    )
    .set(bearer(u.accessToken))
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        cb(null, Buffer.concat(chunks));
      });
    });

function stored(a: Attachment | undefined): string {
  if (!a?.id) throw new Error(`attachment not stored: ${JSON.stringify(a)}`);
  return a.id;
}

async function filesOf(workspaceId: string) {
  const db = stores.mongo.connection.db;
  if (!db) throw new Error('no db');
  return db
    .collection(`${ATTACHMENT_BUCKET}.files`)
    .find({ 'metadata.workspaceId': workspaceId })
    .toArray();
}

async function chunkCount(ids: readonly mongoose.Types.ObjectId[]) {
  const db = stores.mongo.connection.db;
  if (!db) throw new Error('no db');
  return db
    .collection(`${ATTACHMENT_BUCKET}.chunks`)
    .countDocuments({ files_id: { $in: [...ids] } });
}

async function usageBytes(workspaceId: string): Promise<number> {
  const db = stores.mongo.connection.db;
  if (!db) throw new Error('no db');
  const doc = await db
    .collection<{ _id: string; bytes: number }>('storage_usage')
    .findOne({ _id: workspaceId });
  return doc?.bytes ?? 0;
}

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    trustProxy: true,
    storage: {
      // Files may hold half of a workspace's 6 MiB (3 MiB) and never its last 10 %.
      limits: {
        tiers: { demo: 6 * MIB, unverified: 6 * MIB, verified: 6 * MIB },
        owner: 64 * MIB,
        attachments: { share: 0.5, coreReserve: 0.1 },
      },
      measure: () => Promise.resolve(0),
    },
  });
  await inst.api.init();
  await resetDatabase(stores.db);
  owner = await createUser(inst);
  agent = await addMember(inst, owner, owner.workspaceId, 'agent');
  viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
  outsider = await createUser(inst);
  channel = await createChannel(inst, owner, { webhookProvider: 'postmark' });
}, 120_000);

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('inbound mail attachments', () => {
  it('stores allowed types verified by their bytes; spoofed, oversized and excess files stay metadata with a reason', async () => {
    const png = file('png', 300);
    const res = await mail([
      pm('screen.png', 'image/png', png),
      pm('invoice.pdf', 'application/pdf', file('pdf', 500)),
      pm('photo.webp', 'image/webp', file('webp', 200)),
      // An HTML page named like an image, declared as an image: refused by its bytes.
      pm('photo.png', 'image/png', file('html', 120)),
      // A real JPEG declared as text: stored as what it really is.
      pm('scan.txt', 'text/plain', file('jpeg', 90)),
      pm('big.pdf', 'application/pdf', file('pdf', ATTACHMENT_LIMITS.maxBytes + 1)),
      pm('page.html', 'text/html', file('html', 50)),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');
    const { message } = await latest(owner);
    const byName = new Map(message.attachments.map((a) => [a.name, a]));
    expect(byName.get('screen.png')).toMatchObject({
      contentType: 'image/png',
      size: png.length,
      note: null,
      previewable: true,
    });
    expect(byName.get('invoice.pdf')).toMatchObject({
      contentType: 'application/pdf',
      note: null,
      previewable: false,
    });
    expect(byName.get('photo.webp')?.previewable).toBe(true);
    // Stored under an extension that matches what it really is.
    expect(byName.get('scan.jpg')).toMatchObject({ contentType: 'image/jpeg', note: null });
    expect(byName.get('photo.png')).toMatchObject({
      id: null,
      note: 'unsupported_type',
      previewable: false,
    });
    expect(byName.get('big.pdf')).toMatchObject({ id: null, note: 'too_large' });
    expect(byName.get('page.html')).toMatchObject({ id: null, note: 'unsupported_type' });
    for (const a of message.attachments) expect(a.id === null).toBe(a.note !== null);
  });

  it('saves files under their real extension, strips bidi characters and refuses image polyglots', async () => {
    const pdfPage = Buffer.from('%PDF-1.4\n<html><script>alert(1)</script></html>');
    const res = await mail([
      pm(
        'receipt\u202Egnp.html',
        'image/png',
        Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from('<html><script>alert(1)</script>')]),
      ),
      pm('invoice.html', 'text/html', pdfPage),
      pm('invoice\u202Efdp.exe', 'application/pdf', file('pdf', 200)),
    ]);
    expect(res.status).toBe(200);
    const { ticket, message } = await latest(owner);
    expect(message.attachments.map((a) => [a.name, a.note])).toEqual([
      ['receiptgnp.html', 'unsupported_type'],
      ['invoice.pdf', null],
      ['invoicefdp.pdf', null],
    ]);
    const dl = await download(owner, {
      ticketId: ticket.id,
      messageId: message.id,
      attachmentId: stored(message.attachments[1]),
    });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toBe(
      `attachment; filename="invoice.pdf"; filename*=UTF-8''invoice.pdf`,
    );
  });

  it('a file stored under a misleading name before the fix still downloads with its real extension', async () => {
    await mail([pm('old.png', 'image/png', file('png', 120))]);
    const { ticket, message } = await latest(owner);
    const id = stored(message.attachments[0]);
    const db = stores.mongo.connection.db;
    if (!db) throw new Error('no db');
    await db
      .collection(`${ATTACHMENT_BUCKET}.files`)
      .updateOne(
        { _id: new mongoose.Types.ObjectId(id) },
        { $set: { 'metadata.name': 'old.html' } },
      );
    const dl = await download(owner, {
      ticketId: ticket.id,
      messageId: message.id,
      attachmentId: id,
    });
    expect(dl.headers['content-disposition']).toContain('filename="old.png"');
  });

  it('stores at most 5 files per message; the rest are kept as metadata (too_many)', async () => {
    const res = await mail(
      Array.from({ length: 7 }, (_, i) => pm(`p${String(i)}.png`, 'image/png', file('png', 80))),
    );
    expect(res.status).toBe(200);
    const { message } = await latest(owner);
    expect(message.attachments.filter((a) => a.id !== null)).toHaveLength(5);
    expect(message.attachments.slice(5).map((a) => a.note)).toEqual(['too_many', 'too_many']);
  });

  it('a mail with no body but a file opens a ticket whose message is the file (ADR-0023)', async () => {
    const res = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${channel.routeKey ?? ''}`)
      .set(
        'Authorization',
        `Basic ${Buffer.from(`${channel.basicAuth?.username ?? ''}:${channel.basicAuth?.password ?? ''}`).toString('base64')}`,
      )
      .send({
        MessageID: `pm-empty-${String(++seq)}`,
        FromFull: { Email: `empty${String(seq)}@example.com`, Name: 'Cust' },
        ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
        Subject: `Scan ${String(seq)}`,
        TextBody: '',
        Headers: [{ Name: 'Message-ID', Value: `<empty${String(seq)}@example.com>` }],
        Attachments: [pm('scan.pdf', 'application/pdf', file('pdf', 200))],
      });
    expect(res.status, res.text).toBe(200);
    expect(res.body.status).toBe('accepted');
    const { message } = await latest(owner);
    expect(message.text).toBe('');
    expect(message.attachments[0]).toMatchObject({ name: 'scan.pdf', previewable: false });
  });

  /** A body-less mail; `huge` files are listed by Postmark with a size over the 10 MB cap. */
  const bodyless = (files: ReturnType<typeof pm>[], huge: string[]) =>
    request(inst.app)
      .post(`${API}/inbound/email/postmark/${channel.routeKey ?? ''}`)
      .set(
        'Authorization',
        `Basic ${Buffer.from(`${channel.basicAuth?.username ?? ''}:${channel.basicAuth?.password ?? ''}`).toString('base64')}`,
      )
      .send({
        MessageID: `pm-dropped-${String(++seq)}`,
        FromFull: { Email: `dropped${String(seq)}@example.com`, Name: 'Cust' },
        ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
        Subject: `Big ${String(seq)}`,
        TextBody: '',
        Headers: [{ Name: 'Message-ID', Value: `<dropped${String(seq)}@example.com>` }],
        Attachments: [
          ...files,
          ...huge.map((name) => ({
            Name: name,
            ContentType: 'video/mp4',
            ContentLength: 11 * 1024 * 1024,
          })),
        ],
      });

  it('a mail with no body whose files were all left out says so and names them', async () => {
    const res = await bodyless([], ['walkthrough.mp4']);
    expect(res.status, res.text).toBe(200);
    const { message } = await latest(owner);
    expect(message.attachments).toEqual([]);
    expect(message.attachmentsOmitted).toBe(1);
    expect(message.text).toBe('(Attachment not kept, over the size limit: walkthrough.mp4)');

    const two = await bodyless([], ['a.mp4', 'b.mp4']);
    expect(two.status, two.text).toBe(200);
    expect((await latest(owner)).message.text).toBe(
      '(2 attachments not kept, over the size limit: a.mp4, b.mp4)',
    );
  });

  it('a mailed image with too many pixels is kept as metadata, noted too_large', async () => {
    const res = await mail([
      pm('huge.png', 'image/png', pngOfSize(20_000, 20_000)),
      pm('ok.png', 'image/png', pngOfSize(800, 600)),
    ]);
    expect(res.status, res.text).toBe(200);
    const { message } = await latest(owner);
    expect(message.attachments.map((a) => [a.name, a.note, a.id === null])).toEqual([
      ['huge.png', 'too_large', true],
      ['ok.png', null, false],
    ]);
  });

  it('a mail with no body that kept one of its files keeps an empty text', async () => {
    const res = await bodyless([pm('scan.pdf', 'application/pdf', file('pdf', 200))], ['big.mp4']);
    expect(res.status, res.text).toBe(200);
    const { message } = await latest(owner);
    expect(message.text).toBe('');
    expect(message.attachments.map((a) => a.name)).toEqual(['scan.pdf']);
    expect(message.attachmentsOmitted).toBe(1);
  });
});

describe('download', () => {
  it('serves a sandboxed, uncacheable download of the exact bytes; inline only for raster images', async () => {
    const png = file('png', 1_000);
    const pdf = file('pdf', 700);
    await mail([pm('shot "1".png', 'image/png', png), pm('bill.pdf', 'application/pdf', pdf)]);
    const { ticket, message } = await latest(owner);
    const [pngA, pdfA] = message.attachments;
    const ref = { ticketId: ticket.id, messageId: message.id, attachmentId: stored(pngA) };

    const res = await download(owner, ref);
    expect(res.status).toBe(200);
    expect(Buffer.compare(res.body as Buffer, png)).toBe(0);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="shot _1_.png"/);
    expect(res.headers['content-disposition']).toContain(`filename*=UTF-8''shot%20%221%22.png`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(res.headers['cache-control']).toBe('private, no-store');

    const inline = await download(owner, ref, '?disposition=inline');
    expect(inline.headers['content-disposition']).toMatch(/^inline;/);
    const pdfInline = await download(
      owner,
      { ...ref, attachmentId: stored(pdfA) },
      '?disposition=inline',
    );
    expect(pdfInline.status).toBe(200);
    expect(pdfInline.headers['content-type']).toBe('application/pdf');
    expect(pdfInline.headers['content-disposition']).toMatch(/^attachment;/);
    expect(Buffer.compare(pdfInline.body as Buffer, pdf)).toBe(0);
  });

  it('members who can read tickets may download; outsiders, other messages and unknown ids get 404', async () => {
    await mail([pm('a.png', 'image/png', file('png', 100))]);
    const first = await latest(owner);
    await mail([pm('b.png', 'image/png', file('png', 100))]);
    const second = await latest(owner);
    const ref = {
      ticketId: first.ticket.id,
      messageId: first.message.id,
      attachmentId: stored(first.message.attachments[0]),
    };
    expect((await download(agent, ref)).status).toBe(200);
    expect((await download(viewer, ref)).status).toBe(200);
    // Another workspace: its own path finds nothing; ours refuses a non-member.
    expect((await download(outsider, ref)).status).toBe(404);
    expect([403, 404]).toContain((await download(outsider, ref, '', owner.workspaceId)).status);
    // The file belongs to another message / ticket.
    const crossed = {
      ticketId: second.ticket.id,
      messageId: second.message.id,
      attachmentId: ref.attachmentId,
    };
    expect((await download(owner, crossed)).status).toBe(404);
    expect((await download(owner, { ...ref, ticketId: second.ticket.id })).status).toBe(404);
    expect(
      (await download(owner, { ...ref, attachmentId: String(new mongoose.Types.ObjectId()) }))
        .status,
    ).toBe(404);
    // A file of another workspace cannot be reached through a message of this one.
    const store = new AttachmentStore(stores.mongo.connection);
    expect(await store.find(outsider.workspaceId, ref.attachmentId)).toBeNull();
  });

  it('a deleted ticket hides its files; purging it removes the files and their chunks and gives the bytes back', async () => {
    const big = file('pdf', 600_000);
    await mail([pm('report.pdf', 'application/pdf', big)]);
    const { ticket, message } = await latest(owner);
    const id = stored(message.attachments[0]);
    const ref = { ticketId: ticket.id, messageId: message.id, attachmentId: id };
    const oid = new mongoose.Types.ObjectId(id);
    expect(await chunkCount([oid])).toBeGreaterThan(0);
    const before = await usageBytes(owner.workspaceId);
    expect(before).toBeGreaterThanOrEqual(big.length);

    const del = await request(inst.app)
      .delete(`${wsPath(owner)}/tickets/${ticket.id}`)
      .set(bearer(owner.accessToken));
    expect(del.status).toBe(200);
    expect((await download(owner, ref)).status).toBe(404);
    // Still there while the ticket can be restored.
    expect(await chunkCount([oid])).toBeGreaterThan(0);

    const purge = await request(inst.app)
      .delete(`${wsPath(owner)}/ticket-trash/${ticket.id}`)
      .set(bearer(owner.accessToken))
      .send({ confirmNumber: ticket.number });
    expect(purge.status).toBe(204);
    expect((await filesOf(owner.workspaceId)).some((f) => String(f._id) === id)).toBe(false);
    expect(await chunkCount([oid])).toBe(0);
    expect(await usageBytes(owner.workspaceId)).toBeLessThanOrEqual(before - big.length);
  });

  it('the retention sweep removes files whose message never committed', async () => {
    const store = new AttachmentStore(stores.mongo.connection);
    const ws = toWorkspaceId(owner.workspaceId);
    const orphanId = await store.put(
      {
        workspaceId: ws,
        ticketId: String(new mongoose.Types.ObjectId()),
        messageId: String(new mongoose.Types.ObjectId()),
        contentType: 'image/png',
        name: 'orphan.png',
        sha256: 'x',
      },
      file('png', 400),
    );
    const db = stores.mongo.connection.db;
    if (!db) throw new Error('no db');
    // Uploaded two hours ago (in-flight uploads, younger than an hour, are never touched).
    await db
      .collection(`${ATTACHMENT_BUCKET}.files`)
      .updateOne({ _id: orphanId }, { $set: { uploadDate: new Date(Date.now() - 2 * 3_600_000) } });
    await mail([pm('kept.png', 'image/png', file('png', 100))]);
    const { message } = await latest(owner);
    const kept = new mongoose.Types.ObjectId(stored(message.attachments[0]));
    await db
      .collection(`${ATTACHMENT_BUCKET}.files`)
      .updateOne({ _id: kept }, { $set: { uploadDate: new Date(Date.now() - 2 * 3_600_000) } });

    // More orphans than one page of the scan: every one of them is examined.
    const more = [];
    for (let i = 0; i < 5; i++) {
      more.push(
        await store.put(
          {
            workspaceId: ws,
            ticketId: String(new mongoose.Types.ObjectId()),
            messageId: String(new mongoose.Types.ObjectId()),
            contentType: 'image/png',
            name: `orphan${String(i)}.png`,
            sha256: 'x',
          },
          file('png', 100),
        ),
      );
    }
    await db
      .collection(`${ATTACHMENT_BUCKET}.files`)
      .updateMany(
        { _id: { $in: more } },
        { $set: { uploadDate: new Date(Date.now() - 3 * 3_600_000) } },
      );
    const scanned = await store.orphans(
      new Date(Date.now() - 49 * 3_600_000),
      new Date(Date.now() - 3_600_000),
      2,
    );
    const found = new Set(scanned.map((o) => String(o.id)));
    for (const id of [orphanId, ...more]) expect(found.has(String(id))).toBe(true);
    expect(found.has(String(kept))).toBe(false);

    const removed = await inst.api.ticketing.attachments.sweepOrphans(new Date());
    expect(removed).toBeGreaterThanOrEqual(6);
    expect(await chunkCount([orphanId, ...more])).toBe(0);
    expect(await chunkCount([kept])).toBeGreaterThan(0);
  });
});

describe('merge and purge', () => {
  it("files follow merged messages: purging the merged source keeps the target ticket's files", async () => {
    const aBytes = file('png', 700);
    const bBytes = file('png', 900);
    await mail([pm('a.png', 'image/png', aBytes)]);
    const a = await latest(owner);
    await mail([pm('b.png', 'image/png', bBytes)]);
    const b = await latest(owner);
    const bFile = stored(b.message.attachments[0]);

    const merged = await request(inst.app)
      .post(`${wsPath(owner)}/tickets/${a.ticket.id}/merge`)
      .set(bearer(owner.accessToken))
      .send({ sourceTicketIds: [b.ticket.id] });
    expect(merged.status).toBe(200);
    const meta = (await filesOf(owner.workspaceId)).find((f) => String(f._id) === bFile);
    expect(meta?.['metadata']).toMatchObject({ ticketId: a.ticket.id });

    expect(
      (
        await request(inst.app)
          .delete(`${wsPath(owner)}/tickets/${b.ticket.id}`)
          .set(bearer(owner.accessToken))
      ).status,
    ).toBe(200);
    const purge = await request(inst.app)
      .delete(`${wsPath(owner)}/ticket-trash/${b.ticket.id}`)
      .set(bearer(owner.accessToken))
      .send({ confirmNumber: b.ticket.number });
    expect(purge.status).toBe(204);

    const ref = { ticketId: a.ticket.id, messageId: b.message.id, attachmentId: bFile };
    const dl = await download(owner, ref);
    expect(dl.status).toBe(200);
    expect(Buffer.compare(dl.body as Buffer, bBytes)).toBe(0);
  });

  it('a file still recorded under a purged ticket while its message lives elsewhere is kept and re-pointed', async () => {
    // Data merged before files followed their messages: the file names the old ticket.
    await mail([pm('x.png', 'image/png', file('png', 400))]);
    const a = await latest(owner);
    await mail([pm('y.png', 'image/png', file('png', 500))]);
    const b = await latest(owner);
    const yFile = stored(b.message.attachments[0]);
    expect(
      (
        await request(inst.app)
          .post(`${wsPath(owner)}/tickets/${a.ticket.id}/merge`)
          .set(bearer(owner.accessToken))
          .send({ sourceTicketIds: [b.ticket.id] })
      ).status,
    ).toBe(200);
    const db = stores.mongo.connection.db;
    if (!db) throw new Error('no db');
    await db
      .collection(`${ATTACHMENT_BUCKET}.files`)
      .updateOne(
        { _id: new mongoose.Types.ObjectId(yFile) },
        { $set: { 'metadata.ticketId': b.ticket.id } },
      );
    await request(inst.app)
      .delete(`${wsPath(owner)}/tickets/${b.ticket.id}`)
      .set(bearer(owner.accessToken));
    await request(inst.app)
      .delete(`${wsPath(owner)}/ticket-trash/${b.ticket.id}`)
      .set(bearer(owner.accessToken))
      .send({ confirmNumber: b.ticket.number });
    const meta = (await filesOf(owner.workspaceId)).find((f) => String(f._id) === yFile);
    expect(meta?.['metadata']).toMatchObject({ ticketId: a.ticket.id });
    const dl = await download(owner, {
      ticketId: a.ticket.id,
      messageId: b.message.id,
      attachmentId: yFile,
    });
    expect(dl.status).toBe(200);
  });
});

describe('storage quotas', () => {
  it('a full workspace still receives the mail; files it cannot hold are noted quota_exceeded', async () => {
    const full = await createUser(inst);
    const c = await createChannel(inst, full, { webhookProvider: 'postmark' });
    const nearlyTwo = () => file('pdf', Math.floor(1.9 * MIB));
    // 6 MiB allowance: three 1.9 MiB files fit; a fourth does not, but the mail itself does.
    const res = await mail(
      [
        pm('1.pdf', 'application/pdf', nearlyTwo()),
        pm('2.pdf', 'application/pdf', nearlyTwo()),
        pm('3.pdf', 'application/pdf', nearlyTwo()),
      ],
      c,
    );
    expect(res.status).toBe(200);
    const res2 = await mail([pm('4.pdf', 'application/pdf', nearlyTwo())], c);
    expect(res2.status).toBe(200);
    expect(res2.body.status).toBe('accepted');
    const { message } = await latest(full);
    expect(message.attachments.map((a) => a.note)).toContain('quota_exceeded');
    expect(message.text).toBe('See attached.');
  });

  it("the owner's aggregate quota refuses files across workspaces (STORAGE_OWNER_QUOTA_EXCEEDED)", async () => {
    const original = inst.api.storage?.quota ?? null;
    const tight = new StorageQuota({
      connection: stores.mongo.connection,
      profile: () =>
        Promise.resolve({ plan: 'free', verifiedOwner: true, ownerUserId: 'owner-with-many' }),
      limits: { tiers: { demo: 64 * MIB, unverified: 64 * MIB, verified: 64 * MIB }, owner: MIB },
    });
    registerStorageQuota(stores.mongo.connection, tight);
    try {
      const u = await createUser(inst);
      const c = await createChannel(inst, u, { webhookProvider: 'postmark' });
      await mail([pm('big.png', 'image/png', file('png', MIB + 10))], c);
      const { message } = await latest(u);
      expect(message.attachments[0]).toMatchObject({ id: null, note: 'quota_exceeded' });
    } finally {
      registerStorageQuota(stores.mongo.connection, original);
    }
  });
});

describe('chat widget attachments', () => {
  let key = '';
  const w = (path: string) => `${API}/widget${path}`;

  async function session(): Promise<string> {
    const res = await request(inst.app)
      .post(w('/sessions'))
      .set('Origin', SHOP)
      .set('X-Forwarded-For', nextIp())
      .send({ key });
    expect(res.status).toBe(201);
    return res.body.token as string;
  }

  const upload = (
    token: string,
    name: string,
    data: Buffer,
    type: string,
    text?: string,
    ip = nextIp(),
  ) => {
    const req = request(inst.app)
      .post(w('/attachments'))
      .set('Authorization', `Bearer ${token}`)
      .set('Origin', SHOP)
      .set('X-Forwarded-For', ip);
    if (text !== undefined) void req.field('text', text);
    return req.attach('file', data, { filename: name, contentType: type });
  };

  beforeAll(async () => {
    const res = await request(inst.app)
      .patch(`${wsPath(owner)}/widget`)
      .set(bearer(owner.accessToken))
      .send({ enabled: true, allowedOrigins: [SHOP] });
    expect(res.status).toBe(200);
    key = res.body.publicKey as string;
  });

  it('a visitor sends an image; agents can download it, the visitor sees its name', async () => {
    const token = await session();
    const png = file('png', 2_000);
    const res = await upload(token, 'error.png', png, 'image/png', 'This is what I see');
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({
      author: 'visitor',
      text: 'This is what I see',
      attachments: [
        { name: 'error.png', size: png.length, contentType: 'image/png', previewable: true },
      ],
    });
    const { ticket, message } = await latest(owner);
    expect(ticket.channel).toBe('widget');
    const a = message.attachments[0];
    expect(a).toMatchObject({ name: 'error.png', contentType: 'image/png', previewable: true });
    const dl = await download(agent, {
      ticketId: ticket.id,
      messageId: message.id,
      attachmentId: stored(a),
    });
    expect(dl.status).toBe(200);
    expect(Buffer.compare(dl.body as Buffer, png)).toBe(0);
    // Without a caption the file is the message: no invented text (ADR-0023).
    const second = await upload(token, 'invoice.pdf', file('pdf', 300), 'application/pdf');
    expect(second.status).toBe(201);
    expect(second.body.message.text).toBe('');
  });

  it('masks card numbers in file names (thread, widget and the stored file)', async () => {
    const token = await session();
    // A caption without a card number: the flag below comes from the file name alone.
    const res = await upload(
      token,
      'card 4111 1111 1111 1111.png',
      file('png', 200),
      'image/png',
      'Here it is',
    );
    expect(res.status, res.text).toBe(201);
    const shown = res.body.message.attachments[0].name as string;
    expect(shown).not.toMatch(/4111 1111 1111 1111/);
    expect(shown).toMatch(/1111\.png$/);
    const { message } = await latest(owner);
    expect(message.attachments[0]?.name).toBe(shown);
    // The message is flagged like one whose text had a card number.
    const raw = await stores.mongo.connection.db
      ?.collection('messages')
      .findOne({ _id: new mongoose.Types.ObjectId(message.id) });
    expect(raw?.['redactions']).toMatchObject({ cards: 1 });
    const files = await filesOf(owner.workspaceId);
    expect(files.some((f) => String(f['filename']).includes('4111 1111 1111 1111'))).toBe(false);
  });

  it('a write that reports failure after committing keeps its files, units and ticket; a real failure gives them back (review L4)', async () => {
    type Tx = (...args: unknown[]) => Promise<unknown>;
    const svc = inst.api.ticketing.tickets as unknown as { widgetMessageTx: Tx };
    const original = svc.widgetMessageTx;
    const unknownCommit = () =>
      Object.assign(new Error('commit result unknown'), {
        errorLabels: ['UnknownTransactionCommitResult'],
      });
    const quotas = createMongoQuotaStore(stores.mongo.connection);
    const units = () =>
      Promise.all(
        [`wmsg:ws:${owner.workspaceId}`, `wconv:ws:${owner.workspaceId}`].map((k) =>
          quotas.peek(k, 86_400_000),
        ),
      );
    const conversationOf = async (token: string) => {
      const res = await request(inst.app)
        .get(w('/conversation'))
        .set('Authorization', `Bearer ${token}`)
        .set('Origin', SHOP);
      expect(res.status).toBe(200);
      return (res.body.conversation?.id as string | undefined) ?? null;
    };
    const png = file('png', 900);
    try {
      // Committed, then reported as failed (UnknownTransactionCommitResult after a commit).
      svc.widgetMessageTx = async (...args) => {
        await original.apply(svc, args);
        throw unknownCommit();
      };
      const kept = await session();
      const before = await units();
      expect((await upload(kept, 'kept.png', png, 'image/png')).status).toBe(500);
      const { ticket, message } = await latest(owner);
      expect(message.attachments[0]?.name).toBe('kept.png');
      const dl = await download(agent, {
        ticketId: ticket.id,
        messageId: message.id,
        attachmentId: stored(message.attachments[0]),
      });
      expect(dl.status).toBe(200);
      expect(Buffer.compare(dl.body as Buffer, png)).toBe(0);
      // The units stay charged and the visitor keeps the conversation it opened.
      expect(await units()).toEqual(before.map((n) => n + 1));
      expect(await conversationOf(kept)).toBe(ticket.id);

      // Never committed: the written file is removed, the units come back, the claim is released.
      svc.widgetMessageTx = () => Promise.reject(unknownCommit());
      const lost = await session();
      const before2 = await units();
      const name = `lost-${String(Date.now())}.png`;
      expect((await upload(lost, name, file('png', 700), 'image/png')).status).toBe(500);
      const files = await filesOf(owner.workspaceId);
      expect(files.some((f) => f['filename'] === name)).toBe(false);
      expect(await units()).toEqual(before2);
      expect(await conversationOf(lost)).toBeNull();
    } finally {
      svc.widgetMessageTx = original;
    }
  });

  it('refuses spoofed types (415), oversized files (413) and missing tokens (401), storing nothing', async () => {
    const token = await session();
    const before = (await filesOf(owner.workspaceId)).length;
    const spoof = await upload(token, 'cat.png', file('html', 300), 'image/png');
    expect(spoof.status).toBe(415);
    expect(spoof.body.error.reason).toBe('ATTACHMENT_TYPE_NOT_ALLOWED');
    const big = await upload(
      token,
      'big.png',
      file('png', ATTACHMENT_LIMITS.maxBytes + 1),
      'image/png',
    );
    expect(big.status).toBe(413);
    const anon = await request(inst.app)
      .post(w('/attachments'))
      .set('Origin', SHOP)
      .attach('file', file('png', 100), { filename: 'x.png', contentType: 'image/png' });
    expect(anon.status).toBe(401);
    expect((await filesOf(owner.workspaceId)).length).toBe(before);
  });

  it('refuses an image whose header says it is too many pixels (413), storing nothing', async () => {
    const token = await session();
    const before = (await filesOf(owner.workspaceId)).length;
    const wide = await upload(token, 'wide.png', pngOfSize(30_000, 30_000), 'image/png');
    expect(wide.status, wide.text).toBe(413);
    expect(wide.body.error.reason).toBe('ATTACHMENT_TOO_LARGE');
    expect(wide.body.error.message).toContain('pixels');
    expect((await filesOf(owner.workspaceId)).length).toBe(before);
    const fine = await upload(token, 'fine.png', pngOfSize(1_920, 1_080), 'image/png');
    expect(fine.status, fine.text).toBe(201);
  });

  it('limits files per visitor (429 after 5 in 10 minutes)', async () => {
    const token = await session();
    for (let i = 0; i < 5; i++) {
      expect((await upload(token, `s${String(i)}.png`, file('png', 100), 'image/png')).status).toBe(
        201,
      );
    }
    const sixth = await upload(token, 's5.png', file('png', 100), 'image/png');
    expect(sixth.status).toBe(429);
  });

  async function siteOf(u: TestUser): Promise<string> {
    const enabled = await request(inst.app)
      .patch(`${wsPath(u)}/widget`)
      .set(bearer(u.accessToken))
      .send({ enabled: true, allowedOrigins: [SHOP] });
    expect(enabled.status).toBe(200);
    return enabled.body.publicKey as string;
  }

  async function sessionFor(k: string, ip = nextIp()): Promise<string> {
    const s = await request(inst.app)
      .post(w('/sessions'))
      .set('Origin', SHOP)
      .set('X-Forwarded-For', ip)
      .send({ key: k });
    expect(s.status).toBe(201);
    return s.body.token as string;
  }

  const text = (token: string, body: string) =>
    request(inst.app)
      .post(w('/messages'))
      .set('Authorization', `Bearer ${token}`)
      .set('Origin', SHOP)
      .set('X-Forwarded-For', nextIp())
      .send({ text: body });

  it('files stop at the attachment share (413 ATTACHMENT_STORAGE_FULL); text and agents carry on', async () => {
    const u = await createUser(inst);
    const token = await sessionFor(await siteOf(u));
    const near = () => file('pdf', Math.floor(0.9 * MIB));
    // 3 MiB of files: three 0.9 MiB files fit, a fourth does not.
    for (const n of ['1', '2', '3']) {
      expect((await upload(token, `${n}.pdf`, near(), 'application/pdf')).status).toBe(201);
    }
    const fourth = await upload(token, '4.pdf', near(), 'application/pdf');
    expect(fourth.status).toBe(413);
    expect(fourth.body.error.reason).toBe('ATTACHMENT_STORAGE_FULL');
    expect((await filesOf(u.workspaceId)).length).toBe(3);
    // The visitor can still write, and the agents can still reply and open tickets.
    expect((await text(token, 'Never mind the file, the order number is 1234')).status).toBe(201);
    const { ticket } = await latest(u);
    expect(
      (
        await request(inst.app)
          .post(`${wsPath(u)}/tickets/${ticket.id}/replies`)
          .set(bearer(u.accessToken))
          .send({ text: 'Thanks, looking into it.' })
      ).status,
    ).toBe(201);
    expect(
      (
        await request(inst.app)
          .post(`${wsPath(u)}/tickets`)
          .set(bearer(u.accessToken))
          .send({ subject: 'Follow-up', customer: { email: 'f@example.com' }, text: 'x' })
      ).status,
    ).toBe(201);
    // Deleting files gives the share back.
    expect(await usageBytes(u.workspaceId)).toBeLessThan(6 * MIB * 0.9);
  });

  it('one client cannot fill a site with fresh visitor tokens: per-client file limits apply first', async () => {
    const u = await createUser(inst);
    const k = await siteOf(u);
    const ip = nextIp();
    const tokens = [await sessionFor(k, ip), await sessionFor(k, ip), await sessionFor(k, ip)];
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await upload(
        tokens[i % 3] ?? '',
        `f${String(i)}.png`,
        file('png', 200),
        'image/png',
        undefined,
        ip,
      );
      statuses.push(res.status);
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    // Another client of the same site is not affected.
    expect((await upload(tokens[0] ?? '', 'other.png', file('png', 200), 'image/png')).status).toBe(
      201,
    );
  });

  it('a stalled visitor upload holds only its own slot: KB uploads and other clients go on', async () => {
    const u = await createUser(inst);
    const k = await siteOf(u);
    const ip = nextIp();
    const token = await sessionFor(k, ip);
    const { server, base } = await listen(inst);
    const url = new URL(`${base}${w('/attachments')}`);
    const boundary = 'stall0';
    // A slow sender: the file part starts and then nothing more arrives. A client holds one
    // upload slot at a time, so this upload is refused (503) whenever that slot is still taken:
    // by a probe below racing it for the per-client slot, or by an earlier attempt still being
    // torn down. A refusal can arrive late, so it is watched for the whole test, not only for a
    // fixed time, and the upload is opened again.
    let answered = false;
    // Read through a function: the flag changes in a listener, between awaits.
    const wasAnswered = () => answered;
    const open = () => {
      answered = false;
      const req = httpRequest({
        host: url.hostname,
        port: url.port,
        method: 'POST',
        path: url.pathname,
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: SHOP,
          'X-Forwarded-For': ip,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
      });
      req.on('error', () => undefined);
      req.once('response', (r) => {
        if (req === stalled) answered = true;
        r.resume();
      });
      req.write(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`,
      );
      return req;
    };
    let stalled: ReturnType<typeof httpRequest> | null = null;
    const reopen = () => {
      stalled?.destroy();
      stalled = null;
      stalled = open();
    };
    reopen();

    try {
      // Wait until the stalled upload holds its slot: the probe is then refused (503). While the
      // slot is free the probe is refused by its bytes (415), which gives its file allowance
      // back, so probing costs nothing. A stalled upload that was answered is opened again.
      await expect
        .poll(
          async () => {
            if (answered) {
              reopen();
              return 'reopened';
            }
            const r = await upload(token, 'b.png', file('html', 100), 'image/png', undefined, ip);
            return wasAnswered() ? 'answered' : r.status;
          },
          { timeout: 20_000, interval: 250 },
        )
        .toBe(503);
      const kb = await request(inst.app)
        .post(`${wsPath(owner)}/kb/documents/upload`)
        .set(bearer(owner.accessToken))
        .attach('file', Buffer.from('# Returns\n\nWithin 14 days.'), {
          filename: 'returns.md',
          contentType: 'text/markdown',
        });
      expect(kb.status).not.toBe(503);
      expect(kb.status).toBeLessThan(300);
      expect((await upload(token, 'c.png', file('png', 100), 'image/png')).status).toBe(201);
      // The stalled upload was holding its slot the whole time.
      expect(answered).toBe(false);
    } finally {
      (stalled as ReturnType<typeof httpRequest> | null)?.destroy();
      server.close();
    }
  });

  /** Headers of an upload (a 1 000-byte body announced), then the client hangs up. */
  function abortedUpload(base: string, path: string, auth: string, ip: string, delayMs: number) {
    const url = new URL(`${base}${path}`);
    return new Promise<void>((resolve) => {
      const s = connect(Number(url.port), url.hostname, () => {
        s.write(
          `POST ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${auth}\r\nOrigin: ${SHOP}\r\nX-Forwarded-For: ${ip}\r\nContent-Type: multipart/form-data; boundary=zz\r\nContent-Length: 1000\r\n\r\n`,
        );
        setTimeout(() => {
          s.destroy();
          resolve();
        }, delayMs);
      });
      s.on('error', () => {
        resolve();
      });
    });
  }

  it('a client that hangs up before its upload starts gives every slot back (no lock-out)', async () => {
    const u = await createUser(inst);
    const k = await siteOf(u);
    const ip = nextIp();
    const { server, base } = await listen(inst);
    try {
      // More aborts than the whole pool holds, at several points of sign-in and admission.
      for (const delay of [0, 1, 5, 20, 50, 0, 1, 5, 20, 50]) {
        await abortedUpload(base, w('/attachments'), await sessionFor(k, ip), ip, delay);
      }
      await expect
        .poll(() => inst.api.widget.uploadSlots.held(), { timeout: 10_000, interval: 100 })
        .toEqual({ total: 0, workspaces: 0, clients: 0 });
      // The same client, and the site, upload normally afterwards.
      const ok = await upload(
        await sessionFor(k, ip),
        'after.png',
        file('png', 200),
        'image/png',
        undefined,
        ip,
      );
      expect(ok.status, ok.text).toBe(201);
      // Members' KB uploads have the same guarantee.
      for (const delay of [0, 5, 20, 0, 5, 20]) {
        await abortedUpload(
          base,
          `${wsPath(owner)}/kb/documents/upload`,
          owner.accessToken,
          nextIp(),
          delay,
        );
      }
      await expect.poll(() => kbUploadsInFlight(), { timeout: 10_000, interval: 100 }).toBe(0);
    } finally {
      server.close();
    }
  });

  it('accepts a file of exactly 2 MiB, a 1 000-character Hindi caption and a UTF-8 file name', async () => {
    const u = await createUser(inst);
    const token = await sessionFor(await siteOf(u));
    const exact = await upload(
      token,
      'résumé.pdf',
      file('pdf', ATTACHMENT_LIMITS.maxBytes),
      'application/pdf',
      'क'.repeat(1_000),
    );
    expect(exact.status).toBe(201);
    expect(exact.body.message.attachments).toEqual([
      {
        id: expect.stringMatching(/^[a-f0-9]{24}$/) as unknown,
        name: 'résumé.pdf',
        size: ATTACHMENT_LIMITS.maxBytes,
        contentType: 'application/pdf',
        previewable: false,
      },
    ]);
    expect(exact.body.message.text).toBe('क'.repeat(1_000));
    const long = await upload(token, 'a.png', file('png', 100), 'image/png', 'क'.repeat(1_001));
    expect(long.status).toBe(400);
  });

  // ------------------------------------------------------------ visitor file access (ADR-0023)

  /** GET a file of the visitor's conversation as raw bytes. */
  const fetchFile = (
    token: string | null,
    messageId: string,
    attachmentId: string,
    query = '',
    origin = SHOP,
  ) => {
    const req = request(inst.app)
      .get(w(`/messages/${messageId}/attachments/${attachmentId}${query}`))
      .set('Origin', origin)
      .set('X-Forwarded-For', nextIp());
    if (token !== null) void req.set('Authorization', `Bearer ${token}`);
    return req.buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        cb(null, Buffer.concat(chunks));
      });
    });
  };
  const errorCode = (res: { body: unknown }) =>
    (JSON.parse((res.body as Buffer).toString('utf8')) as { error: { code: string } }).error.code;
  const messagesCollection = () => {
    const db = stores.mongo.connection.db;
    if (!db) throw new Error('no db');
    return db.collection('messages');
  };
  const conversationOf = (token: string) =>
    request(inst.app)
      .get(w('/conversation'))
      .set('Authorization', `Bearer ${token}`)
      .set('Origin', SHOP);

  it('a file sent without a caption is a message of its own: empty text, the file names the conversation', async () => {
    const u = await createUser(inst);
    const token = await sessionFor(await siteOf(u));
    const res = await upload(token, 'Screenshot 22-29-10.png', file('png', 400), 'image/png', '  ');
    expect(res.status, res.text).toBe(201);
    expect(res.body.message.text).toBe('');
    expect(res.body.message.attachments[0]).toMatchObject({
      id: expect.stringMatching(/^[a-f0-9]{24}$/) as unknown,
      name: 'Screenshot 22-29-10.png',
      contentType: 'image/png',
      previewable: true,
    });
    const { ticket, message } = await latest(u);
    expect(ticket.subject).toBe('Screenshot 22-29-10.png');
    expect(message.text).toBe('');
    expect(message.attachments).toHaveLength(1);
    // The visitor's thread lists it with its download id.
    const conv = await conversationOf(token);
    expect(conv.status).toBe(200);
    expect(conv.body.messages[0].attachments[0].id).toBe(message.attachments[0]?.id);
    // A text message still needs text.
    const empty = await request(inst.app)
      .post(w('/messages'))
      .set('Authorization', `Bearer ${token}`)
      .set('Origin', SHOP)
      .set('X-Forwarded-For', nextIp())
      .send({ text: ' \n ' });
    expect(empty.status).toBe(400);
  });

  it('a visitor opens the files of their own conversation: sandboxed, uncacheable, inline only for images', async () => {
    const u = await createUser(inst);
    const token = await sessionFor(await siteOf(u));
    const png = file('png', 1_500);
    const pdf = file('pdf', 900);
    const a = await upload(token, 'error.png', png, 'image/png');
    const b = await upload(token, 'receipt.html', pdf, 'application/pdf', 'my receipt');
    expect([a.status, b.status]).toEqual([201, 201]);
    const img = a.body.message.attachments[0] as { id: string };
    const doc = b.body.message.attachments[0] as { id: string };

    const inline = await fetchFile(
      token,
      a.body.message.id as string,
      img.id,
      '?disposition=inline',
    );
    expect(inline.status).toBe(200);
    expect(Buffer.compare(inline.body as Buffer, png)).toBe(0);
    expect(inline.headers['content-type']).toBe('image/png');
    expect(inline.headers['content-disposition']).toBe(
      `inline; filename="error.png"; filename*=UTF-8''error.png`,
    );
    expect(inline.headers['x-content-type-options']).toBe('nosniff');
    expect(inline.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(inline.headers['cache-control']).toBe('private, no-store');
    expect(inline.headers['access-control-allow-origin']).toBe(SHOP);
    expect(inline.headers['access-control-allow-credentials']).toBeUndefined();
    // Without a disposition even an image is an attachment.
    const plain = await fetchFile(token, a.body.message.id as string, img.id);
    expect(plain.headers['content-disposition']).toMatch(/^attachment; filename="error\.png"/);

    // A PDF is always an attachment, saved under its verified extension.
    const saved = await fetchFile(
      token,
      b.body.message.id as string,
      doc.id,
      '?disposition=inline',
    );
    expect(saved.status).toBe(200);
    expect(Buffer.compare(saved.body as Buffer, pdf)).toBe(0);
    expect(saved.headers['content-type']).toBe('application/pdf');
    expect(saved.headers['content-disposition']).toMatch(/^attachment; filename="receipt\.pdf"/);
    expect(
      (await fetchFile(token, a.body.message.id as string, img.id, '?disposition=page')).status,
    ).toBe(400);
  });

  it('never serves another conversation, another workspace, an internal note, a metadata-only file or a deleted conversation', async () => {
    const u = await createUser(inst);
    const site = await siteOf(u);
    const token = await sessionFor(site);
    const sent = await upload(token, 'mine.png', file('png', 300), 'image/png', 'here');
    expect(sent.status).toBe(201);
    const messageId = sent.body.message.id as string;
    const fileId = (sent.body.message.attachments[0] as { id: string }).id;
    expect((await fetchFile(token, messageId, fileId)).status).toBe(200);

    // Another visitor of the same site, and a visitor of another workspace.
    const neighbour = await sessionFor(site);
    expect((await upload(neighbour, 'theirs.png', file('png', 300), 'image/png')).status).toBe(201);
    const nb = await fetchFile(neighbour, messageId, fileId);
    expect(nb.status).toBe(404);
    expect(errorCode(nb)).toBe('NOT_FOUND');
    const stranger = await sessionFor(await siteOf(await createUser(inst)));
    expect((await upload(stranger, 'x.png', file('png', 100), 'image/png')).status).toBe(201);
    expect((await fetchFile(stranger, messageId, fileId)).status).toBe(404);
    // A visitor who has not started a conversation has no files at all.
    expect((await fetchFile(await sessionFor(site), messageId, fileId)).status).toBe(404);

    // Bad and unknown ids: validation, then 404 for ids that are not this message's file.
    expect((await fetchFile(token, 'not-an-id', fileId)).status).toBe(400);
    expect((await fetchFile(token, messageId, '..%2F..%2Fetc')).status).toBe(400);
    expect((await fetchFile(token, messageId, messageId)).status).toBe(404);
    expect((await fetchFile(token, messageId, 'f'.repeat(24))).status).toBe(404);

    // No token, a tampered token, and a request from another origin.
    expect((await fetchFile(null, messageId, fileId)).status).toBe(401);
    expect((await fetchFile(`${token}x`, messageId, fileId)).status).toBe(401);
    const elsewhere = await fetchFile(token, messageId, fileId, '', 'https://evil.example');
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.headers['content-type']).toMatch(/json/);

    // The same message as an internal note (direction is what makes it private): 404.
    const _id = new mongoose.Types.ObjectId(messageId);
    await messagesCollection().updateOne({ _id }, { $set: { direction: 'internal' } });
    expect((await fetchFile(token, messageId, fileId)).status).toBe(404);
    await messagesCollection().updateOne({ _id }, { $set: { direction: 'in' } });
    expect((await fetchFile(token, messageId, fileId)).status).toBe(200);

    // Kept as metadata only: the id no longer names stored content (and the thread says null).
    await messagesCollection().updateOne(
      { _id },
      { $set: { 'attachments.0.fileId': null, 'attachments.0.note': 'not_stored' } },
    );
    expect((await fetchFile(token, messageId, fileId)).status).toBe(404);
    const conv = await conversationOf(token);
    expect(conv.body.messages[0].attachments[0]).toMatchObject({ id: null, previewable: false });
    await messagesCollection().updateOne(
      { _id },
      {
        $set: {
          'attachments.0.fileId': new mongoose.Types.ObjectId(fileId),
          'attachments.0.note': null,
        },
      },
    );
    expect((await fetchFile(token, messageId, fileId)).status).toBe(200);

    // A conversation moved to the trash: its files are gone for the visitor.
    const ticketId = conv.body.conversation.id as string;
    const del = await request(inst.app)
      .delete(`${wsPath(u)}/tickets/${ticketId}`)
      .set(bearer(u.accessToken));
    expect(del.status, del.text).toBe(200);
    expect((await fetchFile(token, messageId, fileId)).status).toBe(404);
  });

  it('limits file reads per visitor (429 after 120 in 10 minutes)', async () => {
    const u = await createUser(inst);
    const token = await sessionFor(await siteOf(u));
    const sent = await upload(token, 'tiny.png', file('png', 64), 'image/png');
    const messageId = sent.body.message.id as string;
    const fileId = (sent.body.message.attachments[0] as { id: string }).id;
    // All 121 reads in one 10-minute window: they take long enough to cross a boundary.
    const release = holdQuotaWindow();
    try {
      for (let i = 0; i < 120; i++) {
        expect((await fetchFile(token, messageId, fileId)).status).toBe(200);
      }
      const over = await fetchFile(token, messageId, fileId);
      expect(over.status).toBe(429);
      expect(errorCode(over)).toBe('RATE_LIMITED');
    } finally {
      release();
    }
  });

  it('an expired visitor token reads nothing (401)', async () => {
    const u = await createUser(inst);
    const token = await sessionFor(await siteOf(u));
    const sent = await upload(token, 'late.png', file('png', 64), 'image/png');
    expect(sent.status).toBe(201);
    inst.clock.advance(61 * 60_000);
    const res = await fetchFile(
      token,
      sent.body.message.id as string,
      (sent.body.message.attachments[0] as { id: string }).id,
    );
    expect(res.status).toBe(401);
  });
});

describe('inbound mail near the quota (M3)', () => {
  it('keeps the mail when its files would take the bytes the message needs; the files are noted', async () => {
    const original = inst.api.storage?.quota ?? null;
    // No core reserve and no separate share: the files alone can reach the workspace limit.
    const tight = new StorageQuota({
      connection: stores.mongo.connection,
      profile: () => Promise.resolve({ plan: 'free', verifiedOwner: true, ownerUserId: null }),
      limits: {
        tiers: { demo: 6 * MIB, unverified: 6 * MIB, verified: 6 * MIB },
        attachments: { share: 1, coreReserve: 0 },
      },
    });
    registerStorageQuota(stores.mongo.connection, tight);
    try {
      const u = await createUser(inst);
      const c = await createChannel(inst, u, { webhookProvider: 'postmark' });
      const img = file('png', 50_000);
      // Room for the file and a few hundred bytes more: not for the message, ticket and customer.
      await tight.setUsage(u.workspaceId, 6 * MIB - img.length - 300);
      const res = await mail([pm('photo.png', 'image/png', img)], c);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');
      const { message } = await latest(u);
      expect(message.text).toBe('See attached.');
      expect(message.attachments[0]).toMatchObject({ id: null, note: 'quota_exceeded' });
      expect(await filesOf(u.workspaceId)).toHaveLength(0);
    } finally {
      registerStorageQuota(stores.mongo.connection, original);
    }
  });
});
