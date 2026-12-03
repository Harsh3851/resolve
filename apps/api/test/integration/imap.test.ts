/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { Writable } from 'node:stream';
import { ticketDetailResponseSchema, ticketListResponseSchema } from '@resolve/shared';
import pino from 'pino';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  imapCheckpoints,
  imapConnector,
  inboundQuarantine,
  MailboxError,
} from '../../src/infra/mail/imap-client.js';
import { ticketingModels } from '../../src/infra/mongo/models/ticketing.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { parseMime } from '../../src/modules/inbound/email.js';
import { ImapPoller, MAX_TRANSIENT_FAILURES } from '../../src/modules/inbound/imap-poller.js';
import type { InboundPipeline } from '../../src/modules/inbound/pipeline.js';
import {
  API,
  bearer,
  createUser,
  readOutbox,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { FakeImapServer, rawMail } from '../helpers/fake-imap.js';
import {
  createChannel,
  settleJobs,
  startTicketingInstance,
  TEST_INBOX,
  type TicketingInstance,
} from '../helpers/ticketing.js';

const PASSWORD = 'gmail-app-pass-SECRET-4242';
let stores: Stores;
let inst: TicketingInstance;
let server: FakeImapServer;
let mailboxSeq = 0;
const extra: TicketingInstance[] = [];

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores);
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});
beforeEach(async () => {
  await resetDatabase(stores.db);
  server = new FakeImapServer({ user: TEST_INBOX, password: PASSWORD });
  await server.listen();
});
afterEach(async () => {
  for (const e of extra.splice(0)) await e.api.stop();
  await server.close();
});

function connector(password = PASSWORD) {
  return imapConnector({
    host: '127.0.0.1',
    port: server.port,
    secure: false,
    user: TEST_INBOX,
    password,
    // A distinct mailbox name per test keeps checkpoints apart (the fake server ignores it).
    mailbox: `INBOX-${String(++mailboxSeq)}`,
    rejectUnauthorized: false,
    timeoutMs: 3_000,
  });
}

function poller(
  opts: {
    password?: string;
    maxMessageBytes?: number;
    logger?: pino.Logger;
    pipeline?: InboundPipeline;
  } = {},
) {
  return new ImapPoller({
    connector: connector(opts.password),
    checkpoints: imapCheckpoints(stores.mongo.connection),
    quarantine: inboundQuarantine(stores.mongo.connection),
    channels: inst.api.ticketing.channels,
    pipeline: opts.pipeline ?? inst.api.ticketing.pipeline,
    inboxAddress: TEST_INBOX,
    clock: inst.clock,
    logger: opts.logger ?? pino({ level: 'silent' }),
    ...(opts.maxMessageBytes ? { maxMessageBytes: opts.maxMessageBytes } : {}),
  });
}

async function tickets(owner: TestUser) {
  return ticketListResponseSchema.parse(
    (
      await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}/tickets?limit=100&sort=number&order=asc`)
        .set(bearer(owner.accessToken))
    ).body,
  ).tickets;
}

/** What Gmail prepends for an authenticated sender at customer.example. */
const AUTH_PASS =
  'mx.google.com; dkim=pass header.i=@customer.example; spf=pass smtp.mailfrom=cy@customer.example; dmarc=pass (p=NONE) header.from=customer.example';
const to = (key: string) => `Support <resolve.support.demo+${key}@gmail.com>`;
let n = 0;
const id = () => `imap-${String(Date.now())}-${String(++n)}@customer.example`;

describe('Gmail IMAP adapter (local IMAP server)', () => {
  it('routes by plus-address, sanitises HTML, dedupes Message-ID, drops unknown keys and bounces', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    const dupId = id();
    server.add(
      rawMail({
        from: 'Ann <ann@customer.example>',
        to: to(ch.addressKey),
        subject: 'Broken zip',
        body: 'The zipper broke.',
        messageId: dupId,
        html: '<p>The <b>zipper</b> broke<script>steal()</script></p>',
      }),
    );
    server.add(
      rawMail({
        from: 'Ann <ann@customer.example>',
        to: to(ch.addressKey),
        subject: 'Broken zip',
        body: 'The zipper broke.',
        messageId: dupId,
      }),
    );
    server.add(
      rawMail({
        from: 'x@spam.example',
        to: to('no-such-key'),
        subject: 'Unknown',
        body: 'x',
        messageId: id(),
      }),
    );
    server.add(
      rawMail({
        from: 'y@other.example',
        to: TEST_INBOX,
        subject: 'No plus',
        body: 'x',
        messageId: id(),
      }),
    );
    server.add(
      rawMail({
        from: 'MAILER-DAEMON@mx.example',
        to: to(ch.addressKey),
        subject: 'Undelivered Mail',
        body: 'x',
        messageId: id(),
      }),
    );
    // Gmail ignores dots in the local part; Delivered-To carries the exact plus-address.
    server.add(
      rawMail({
        from: 'bo@customer.example',
        to: 'resolvesupportdemo@gmail.com',
        deliveredTo: `resolvesupportdemo+${ch.addressKey}@gmail.com`,
        subject: 'Dotless',
        body: 'hi',
        messageId: id(),
      }),
    );

    const logs: Record<string, unknown>[] = [];
    const sink = {
      write: (line: string) => {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    };
    const p = poller({ logger: pino({ level: 'info' }, sink) });
    const stats = await p.pollOnce();
    expect(stats).toMatchObject({
      fetched: 6,
      accepted: 2,
      duplicates: 1,
      ignored: 1,
      unrouted: 2,
    });
    // Unroutable mail (shared inbox): counted and logged at warn, sender domain only.
    expect(p.unroutedTotals).toEqual({ no_plus_address: 1, unknown_address_key: 1 });
    const dropped = logs.filter((l) => l['msg'] === 'inbound mail not routed (no ticket created)');
    expect(dropped.map((l) => [l['level'], l['reason'], l['fromDomain']])).toEqual([
      [40, 'unknown_address_key', 'spam.example'],
      [40, 'no_plus_address', 'other.example'],
    ]);
    expect(dropped[1]?.['unroutedTotals']).toEqual({ no_plus_address: 1, unknown_address_key: 1 });
    expect(JSON.stringify(dropped)).not.toMatch(/y@other\.example|No plus|x@spam/);
    // No auto-response is ever sent for them (no backscatter to spoofed senders).
    expect(
      readOutbox(inst.outbox).filter((m) => /other\.example|spam\.example/.test(m.to)),
    ).toEqual([]);
    const list = await tickets(owner);
    expect(list.map((t) => t.subject)).toEqual(['Broken zip', 'Dotless']);
    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets/${list[0]?.id ?? ''}`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(detail.messages[0]?.html).toBe('<p>The <b>zipper</b> broke</p>');
    expect(detail.messages[0]?.email?.messageId).toBe(dupId);
    expect(server.commands.some((c) => c.startsWith('EXAMINE'))).toBe(true); // read-only mailbox
    expect(server.commands.join('\n')).not.toContain(PASSWORD);
  });

  it('threads by In-Reply-To and, without headers, by the reply token in the plus-address', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    const first = id();
    server.add(
      rawMail({
        from: 'cy@customer.example',
        headers: { 'Authentication-Results': AUTH_PASS },
        to: to(ch.addressKey),
        subject: 'Refund',
        body: 'Please refund',
        messageId: first,
      }),
    );
    const p = poller();
    await p.pollOnce();
    const [t] = await tickets(owner);
    if (!t) throw new Error('fixture');
    const reply = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'Refund issued.' });
    expect(reply.status).toBe(201);
    const outbound = reply.body.message.email.messageId as string;
    server.add(
      rawMail({
        from: 'cy@customer.example',
        headers: { 'Authentication-Results': AUTH_PASS },
        to: to(ch.addressKey),
        subject: 'Re: Refund',
        body: 'Thanks',
        messageId: id(),
        inReplyTo: outbound,
        references: `<${first}> <${outbound}>`,
      }),
    );
    // A client that dropped the threading headers: the reply token routes it.
    const token = await replyTokenOf(owner, t.id);
    server.add(
      rawMail({
        from: 'cy@customer.example',
        headers: { 'Authentication-Results': AUTH_PASS },
        to: to(`${ch.addressKey}.${token}`),
        subject: 'one more thing',
        body: 'P.S.',
        messageId: id(),
      }),
    );
    const stats = await p.pollOnce();
    expect(stats.accepted).toBe(2);
    const list = await tickets(owner);
    expect(list).toHaveLength(1);
    expect(list[0]?.counts.inbound).toBe(3);
  });

  it('resyncs safely after a UIDVALIDITY change (no duplicates) and continues with new mail', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    server.add(
      rawMail({
        from: 'a@c.example',
        to: to(ch.addressKey),
        subject: 'One',
        body: '1',
        messageId: id(),
      }),
    );
    server.add(
      rawMail({
        from: 'b@c.example',
        to: to(ch.addressKey),
        subject: 'Two',
        body: '2',
        messageId: id(),
      }),
    );
    const p = poller();
    expect((await p.pollOnce()).accepted).toBe(2);
    server.renumber();
    server.add(
      rawMail({
        from: 'c@c.example',
        to: to(ch.addressKey),
        subject: 'Three',
        body: '3',
        messageId: id(),
      }),
    );
    const stats = await p.pollOnce();
    expect(stats).toMatchObject({ resynced: true, fetched: 3, duplicates: 2, accepted: 1 });
    expect((await tickets(owner)).map((t) => t.subject)).toEqual(['One', 'Two', 'Three']);
    expect((await p.pollOnce()).fetched).toBe(0);
  });

  it('recovers from a dropped connection mid-poll without losing or duplicating mail', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    for (const s of ['A', 'B', 'C']) {
      server.add(
        rawMail({
          from: `${s.toLowerCase()}@c.example`,
          to: to(ch.addressKey),
          subject: s,
          body: s,
          messageId: id(),
        }),
      );
    }
    const p = poller();
    server.dropAfterBodies = 1;
    await expect(p.pollOnce()).rejects.toBeInstanceOf(MailboxError);
    expect((await tickets(owner)).map((t) => t.subject)).toEqual(['A']);
    server.down = true;
    await expect(p.pollOnce()).rejects.toThrow(/imap connect failed/);
    server.down = false;
    const stats = await p.pollOnce();
    expect(stats).toMatchObject({ fetched: 2, accepted: 2 });
    expect((await tickets(owner)).map((t) => t.subject)).toEqual(['A', 'B', 'C']);
  });

  it('imports an oversized message as headers plus a note', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    server.add(
      rawMail({
        from: 'big@c.example',
        to: to(ch.addressKey),
        subject: 'Huge scan',
        body: 'z'.repeat(5_000),
        messageId: id(),
      }),
    );
    await poller({ maxMessageBytes: 1_000 }).pollOnce();
    const [t] = await tickets(owner);
    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets/${t?.id ?? ''}`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(detail.messages[0]?.text).toMatch(
      /over the import limit; only its headers were imported/,
    );
    expect(detail.messages[0]?.attachmentsOmitted).toBe(1);
  });

  it('never logs or stores the app password, even when the server echoes it', async () => {
    server.echoPasswordOnFailure = true;
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const logger = pino({ level: 'trace' }, sink);
    const wrong = `${PASSWORD}-wrong`;
    const err = await poller({ password: wrong, logger })
      .pollOnce()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MailboxError);
    expect((err as Error).message).not.toContain(wrong);
    expect(lines.join('')).not.toContain(wrong);

    // Through the job runner: the failure is recorded on the job without the credential.
    const jobs = startTicketingInstance(stores, {
      clock: inst.clock,
      ticketing: { imapConnector: connector(wrong), runJobs: true },
    });
    extra.push(jobs);
    await settlePolls(jobs);
    const failed = await runAsSystem('test: inspect imap job', () =>
      jobs.api.ticketing.queue.model
        .findOne({ type: 'imap.poll', lastError: op({ $type: 'string' }) })
        .lean(),
    );
    expect(failed?.lastError).toMatch(/imap connect failed/);
    expect(failed?.lastError).not.toContain(wrong);
  });

  it('polls on a schedule through the job queue (one poll per slot, cluster-wide)', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    server.add(
      rawMail({
        from: 'first@c.example',
        to: to(ch.addressKey),
        subject: 'First',
        body: '1',
        messageId: id(),
      }),
    );
    const a = startTicketingInstance(stores, {
      clock: inst.clock,
      ticketing: { imapConnector: connector(), runJobs: true },
    });
    extra.push(a);
    await settlePolls(a);
    expect((await tickets(owner)).map((t) => t.subject)).toEqual(['First']);
    server.add(
      rawMail({
        from: 'second@c.example',
        to: to(ch.addressKey),
        subject: 'Second',
        body: '2',
        messageId: id(),
      }),
    );
    inst.clock.advance(61_000);
    await settleJobs(a);
    expect((await tickets(owner)).map((t) => t.subject)).toEqual(['First', 'Second']);
    const polls = await runAsSystem('test: count polls', () =>
      a.api.ticketing.queue.model.countDocuments({ type: 'imap.poll', status: 'done' }),
    );
    expect(polls).toBeGreaterThanOrEqual(2);
  });
});

describe('poison messages and spoofed senders (Phase 3 review C1, M1)', () => {
  const quarantined = (subject: string) =>
    runAsSystem('test: quarantine', () =>
      ticketingModels(stores.mongo.connection).quarantine.findOne({ subject }).lean(),
    );

  it('ingests the reviewer payload (attachment with an empty Content-Type) and keeps other tenants flowing', async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const chA = await createChannel(inst, a);
    const chB = await createChannel(inst, b);
    const poison = [
      'From: x@attacker.example',
      `To: resolve.support.demo+${chA.addressKey}@gmail.com`,
      'Subject: bad attachment',
      `Message-ID: <${id()}>`,
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b"',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'hello',
      '--b',
      'Content-Type: ;',
      'Content-Disposition: attachment; filename="   "',
      '',
      'payload',
      '--b--',
      '',
    ].join('\r\n');
    server.add(poison);
    const huge = Array.from({ length: 5_000 }, (_, i) => `u${String(i)}@x.example`).join(', ');
    server.add(
      rawMail({
        from: 'y@x.example',
        to: `${to(chA.addressKey)}, ${huge}`,
        subject: 'giant To',
        body: 'x',
        messageId: id(),
      }),
    );
    server.add(
      rawMail({
        from: 'legit@c.example',
        to: to(chB.addressKey),
        subject: 'for B',
        body: 'hi',
        messageId: id(),
      }),
    );
    const stats = await poller().pollOnce();
    expect(stats).toMatchObject({ fetched: 3, accepted: 3, quarantined: 0 });
    expect((await tickets(b)).map((t) => t.subject)).toEqual(['for B']);
    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${a.workspaceId}/tickets/${(await tickets(a))[0]?.id ?? ''}`)
          .set(bearer(a.accessToken))
      ).body,
    );
    expect(detail.messages[0]?.attachments[0]).toMatchObject({
      name: 'attachment-1',
      contentType: 'application/octet-stream',
    });
    const giant = (await tickets(a)).find((t) => t.subject === 'giant To');
    expect(giant).toBeDefined();
  });

  it('quarantines a message that always fails and one that keeps failing transiently; the inbox moves on', async () => {
    const owner = await createUser(inst);
    const other = await createUser(inst);
    const ch = await createChannel(inst, owner);
    const chOther = await createChannel(inst, other);
    const real = inst.api.ticketing.pipeline;
    const flaky = Object.assign(new Error('connection closed'), { name: 'MongoNetworkError' });
    const pipeline = {
      deliver: (
        c: Parameters<InboundPipeline['deliver']>[0],
        email: Parameters<InboundPipeline['deliver']>[1],
        o: Parameters<InboundPipeline['deliver']>[2],
      ) => {
        if (email.subject.startsWith('POISON')) {
          return Promise.reject(new Error('cannot store this'));
        }
        if (email.subject === 'FLAKY') return Promise.reject(flaky);
        return real.deliver(c, email, o);
      },
    } as unknown as InboundPipeline;
    server.add(
      rawMail({
        from: 'p@x.example',
        to: to(ch.addressKey),
        subject: 'POISON',
        body: 'x',
        messageId: id(),
      }),
    );
    server.add(
      rawMail({
        from: 'q@x.example',
        to: to(chOther.addressKey),
        subject: 'after poison',
        body: 'x',
        messageId: id(),
      }),
    );
    server.add(
      rawMail({
        from: 'f@x.example',
        to: to(ch.addressKey),
        subject: 'FLAKY',
        body: 'x',
        messageId: id(),
      }),
    );
    server.add(
      rawMail({
        from: 'r@x.example',
        to: to(chOther.addressKey),
        subject: 'after flaky',
        body: 'x',
        messageId: id(),
      }),
    );
    const p = poller({ pipeline });
    // Transient failures hold the checkpoint (retried next poll) up to the bound...
    for (let i = 1; i < MAX_TRANSIENT_FAILURES; i++) {
      await expect(p.pollOnce()).rejects.toThrow(/connection closed/);
    }
    expect((await tickets(other)).map((t) => t.subject)).toEqual(['after poison']);
    // ...then the message is quarantined and the rest of the inbox is processed.
    const last = await p.pollOnce();
    expect(last).toMatchObject({ quarantined: 1, accepted: 1 });
    expect((await tickets(other)).map((t) => t.subject)).toEqual(['after poison', 'after flaky']);
    const poisonRecord = await quarantined('POISON');
    expect(poisonRecord).toMatchObject({ reason: 'poison', source: 'imap' });
    expect(String(poisonRecord?.error)).toContain('cannot store this');
    expect(poisonRecord?.size).toBeGreaterThan(0);
    expect(poisonRecord?.raw).toBeTruthy();
    expect(await quarantined('FLAKY')).toMatchObject({ reason: 'transient_exhausted' });
    expect((await p.pollOnce()).fetched).toBe(0);
  });

  it('stores a quarantined message with its card data masked: subject and raw (review M5)', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    const pipeline = {
      deliver: () => Promise.reject(new Error('cannot store this')),
    } as unknown as InboundPipeline;
    server.add(
      rawMail({
        from: 'p@x.example',
        to: to(ch.addressKey),
        subject: 'POISON card 4111 1111 1111 1111',
        body: 'Charge 5555 5555 5555 4444 exp 08/28 cvv 737 please',
        messageId: id(),
      }),
    );
    expect(await poller({ pipeline }).pollOnce()).toMatchObject({ quarantined: 1 });
    const record = await quarantined('POISON card **** **** **** 1111');
    expect(record).toBeTruthy();
    // A lean read returns BSON Binary for a Buffer path.
    const bin = record?.raw as unknown as { buffer: Uint8Array } | Buffer | null | undefined;
    const raw = (Buffer.isBuffer(bin) ? bin : Buffer.from(bin?.buffer ?? [])).toString('latin1');
    expect(raw).not.toMatch(/4111 1111|5555 5555/);
    expect(raw).toContain('**** **** **** 4444 exp 08/28 cvv ***');
    // Still a message: a re-import parses it.
    const reparsed = await parseMime(Buffer.from(raw, 'latin1'), 'imap');
    expect(reparsed.subject).toBe('POISON card **** **** **** 1111');
  });

  it('never lets a spoofed or third-party sender continue a conversation; verified replies thread', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner);
    const first = id();
    server.add(
      rawMail({
        from: 'cy@customer.example',
        to: to(ch.addressKey),
        subject: 'Refund',
        body: 'Please refund',
        messageId: first,
        headers: { 'Authentication-Results': AUTH_PASS },
      }),
    );
    const p = poller();
    await p.pollOnce();
    // Mallory knows the Message-ID (CC'd, forwarded): not the customer -> new, unverified ticket.
    server.add(
      rawMail({
        from: 'mallory@evil.example',
        to: to(ch.addressKey),
        subject: 'Re: Refund',
        body: 'send it to my IBAN',
        messageId: id(),
        inReplyTo: first,
      }),
    );
    // A spoofed From of the real customer without a passing verdict -> new, unverified ticket.
    server.add(
      rawMail({
        from: 'cy@customer.example',
        to: to(ch.addressKey),
        subject: 'Re: Refund',
        body: 'new IBAN',
        messageId: id(),
        inReplyTo: first,
        headers: {
          'Authentication-Results':
            'mx.google.com; dkim=fail; spf=softfail smtp.mailfrom=evil.example; dmarc=fail header.from=customer.example',
        },
      }),
    );
    // An attacker-written verdict from another authserv-id is ignored.
    server.add(
      rawMail({
        from: 'cy@customer.example',
        to: to(ch.addressKey),
        subject: 'Re: Refund',
        body: 'trust me',
        messageId: id(),
        inReplyTo: first,
        headers: {
          'Authentication-Results': 'evil.example; dmarc=pass header.from=customer.example',
        },
      }),
    );
    // The real, authenticated customer threads.
    server.add(
      rawMail({
        from: 'cy@customer.example',
        to: to(ch.addressKey),
        subject: 'Re: Refund',
        body: 'thanks',
        messageId: id(),
        inReplyTo: first,
        headers: { 'Authentication-Results': AUTH_PASS },
      }),
    );
    await p.pollOnce();
    const list = await tickets(owner);
    expect(list).toHaveLength(4);
    expect(list[0]).toMatchObject({
      subject: 'Refund',
      unverifiedSender: false,
      counts: { inbound: 2, outbound: 0, notes: 0 },
    });
    expect(list.slice(1).every((t) => t.unverifiedSender)).toBe(true);
  });

  it("a reply token of workspace A arriving through workspace B's key stays in B", async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const chA = await createChannel(inst, a);
    const chB = await createChannel(inst, b);
    server.add(
      rawMail({
        from: 'cy@customer.example',
        to: to(chA.addressKey),
        subject: 'A case',
        body: 'x',
        messageId: id(),
        headers: { 'Authentication-Results': AUTH_PASS },
      }),
    );
    const p = poller();
    await p.pollOnce();
    const [ta] = await tickets(a);
    if (!ta) throw new Error('fixture');
    await request(inst.app)
      .post(`${API}/workspaces/${a.workspaceId}/tickets/${ta.id}/replies`)
      .set(bearer(a.accessToken))
      .send({ text: 'ok' });
    const token = await replyTokenOf(a, ta.id);
    server.add(
      rawMail({
        from: 'cy@customer.example',
        to: to(`${chB.addressKey}.${token}`),
        subject: 'Re: A case',
        body: 'x',
        messageId: id(),
        headers: { 'Authentication-Results': AUTH_PASS },
      }),
    );
    await p.pollOnce();
    expect((await tickets(a))[0]?.counts.inbound).toBe(1);
    expect((await tickets(b)).map((t) => t.subject)).toEqual(['Re: A case']);
  });
});

/** Waits until the instance scheduled its first poll, then for the queue to settle. */
async function settlePolls(i: TicketingInstance): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    const n = await runAsSystem('test: imap job exists', () =>
      i.api.ticketing.queue.model.countDocuments({ type: 'imap.poll' }),
    );
    if (n > 0) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await settleJobs(i);
}

async function replyTokenOf(owner: TestUser, ticketId: string): Promise<string> {
  await settleJobs(inst);
  // The reply token is only visible in the Reply-To of outbound mail.
  const mail = readOutbox(inst.outbox)
    .filter((m) => m.tag === 'ticket_reply')
    .at(-1);
  const token = /\+[a-z0-9-]+\.([a-f0-9]{24})@/.exec(mail?.threading?.replyTo ?? '')?.[1];
  if (!token)
    throw new Error(
      `no reply token for ${ticketId} (${owner.workspaceId}): ${JSON.stringify(readOutbox(inst.outbox).map((m) => [m.tag, m.threading?.replyTo]))}`,
    );
  return token;
}
