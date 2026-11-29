/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { Writable } from 'node:stream';
import { ticketDetailResponseSchema, ticketListResponseSchema } from '@resolve/shared';
import pino from 'pino';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { imapCheckpoints, imapConnector, MailboxError } from '../../src/infra/mail/imap-client.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { ImapPoller } from '../../src/modules/inbound/imap-poller.js';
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

function poller(opts: { password?: string; maxMessageBytes?: number; logger?: pino.Logger } = {}) {
  return new ImapPoller({
    connector: connector(opts.password),
    checkpoints: imapCheckpoints(stores.mongo.connection),
    channels: inst.api.ticketing.channels,
    pipeline: inst.api.ticketing.pipeline,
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

const to = (key: string) => `Support <resolve.support.demo+${key}@gmail.com>`;
let n = 0;
const id = () => `imap-${String(Date.now())}-${String(++n)}@customer.example`;

describe('Gmail IMAP adapter (local IMAP server)', () => {
  it('routes by plus-address, sanitises HTML, dedupes Message-ID, drops unknown keys and bounces', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner, { addressKey: `acme-${String(Date.now())}` });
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

    const stats = await poller().pollOnce();
    expect(stats).toMatchObject({
      fetched: 6,
      accepted: 2,
      duplicates: 1,
      ignored: 1,
      unrouted: 2,
    });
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
    const ch = await createChannel(inst, owner, { addressKey: `thr-${String(Date.now())}` });
    const first = id();
    server.add(
      rawMail({
        from: 'cy@customer.example',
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
    const ch = await createChannel(inst, owner, { addressKey: `uv-${String(Date.now())}` });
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
    const ch = await createChannel(inst, owner, { addressKey: `drop-${String(Date.now())}` });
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
    const ch = await createChannel(inst, owner, { addressKey: `big-${String(Date.now())}` });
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
    const ch = await createChannel(inst, owner, { addressKey: `job-${String(Date.now())}` });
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
