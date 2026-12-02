/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { messageResultSchema } from '@resolve/shared';
import PostalMime from 'postal-mime';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GMAIL_SEND_SCOPE, GmailApiMailer } from '../../src/infra/mail/gmail-api.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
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
import { silentLogger } from '../helpers/test-app.js';
import {
  createChannel,
  createTicket,
  settleJobs,
  startTicketingInstance,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/*
 * Ticket replies through the Gmail API transport (ADR-0020), end to end: reply -> mail.send job
 * -> GuardedMailer -> GmailApiMailer -> a local stub of Google's endpoints. Checks the raw
 * message Gmail receives (threading, plus-addressed Reply-To) and how each failure class is
 * recorded: permanent -> dead-lettered at once, transient -> retried, provider quota with a
 * reset time -> deferred without spending an attempt.
 */

type Reply = (res: ServerResponse) => void;
const json = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

let stores: Stores;
let inst: TicketingInstance;
/** Sign-up needs the outbox transport (the harness reads verification tokens from it). */
let accounts: TicketingInstance;
let stub: Server;
const raws: string[] = [];
let sendScript: Reply[] = [];

beforeAll(async () => {
  stub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/token') {
        json(res, 200, { access_token: 'at', expires_in: 3_600, scope: GMAIL_SEND_SCOPE });
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { raw: string };
      raws.push(Buffer.from(body.raw, 'base64url').toString('utf8'));
      const next = sendScript.shift();
      if (next) next(res);
      else json(res, 200, { id: 'gmail-id', threadId: 'gmail-thread' });
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((stub.address() as AddressInfo).port)}`;
  stores = await startStores();
  accounts = startTicketingInstance(stores);
  inst = startTicketingInstance(stores, {
    mailer: new GmailApiMailer(
      {
        from: 'Resolve Support <resolve.support.demo@gmail.com>',
        clientId: 'cid',
        clientSecret: 'csecret',
        refreshToken: 'rtoken',
        tokenUrl: `${base}/token`,
        apiBaseUrl: base,
        sleep: () => Promise.resolve(),
      },
      silentLogger,
    ),
  });
});
afterAll(async () => {
  await inst.api.stop();
  await accounts.api.stop();
  await stopStores(stores);
  stub.closeAllConnections();
  await new Promise((r) => stub.close(r));
});
beforeEach(async () => {
  await resetDatabase(stores.db);
  raws.length = 0;
  sendScript = [];
});

async function reply(owner: TestUser, ticketId: string) {
  const res = await request(inst.app)
    .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/replies`)
    .set(bearer(owner.accessToken))
    .send({ text: 'A replacement is on its way.' });
  expect(res.status).toBe(201);
  return messageResultSchema.parse(res.body).message;
}

const job = (owner: TestUser, messageId: string) =>
  runAsSystem('test: inspect job', () =>
    inst.api.ticketing.queue.findByKey(`mail:${messageId}`, owner.workspaceId),
  );

async function delivery(owner: TestUser, ticketId: string) {
  const detail = await request(inst.app)
    .get(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}`)
    .set(bearer(owner.accessToken));
  return (
    detail.body.messages as {
      direction: string;
      delivery: { status: string; attempts: number; lastError: string | null };
    }[]
  ).find((m) => m.direction === 'out')?.delivery;
}

describe('ticket replies over the Gmail API transport', () => {
  it('delivers the reply with its threading headers and plus-addressed Reply-To', async () => {
    const owner = await createUser(accounts);
    const channel = await createChannel(inst, owner);
    const t = await createTicket(inst, owner, { customer: { email: 'gmail.target@example.com' } });
    const message = await reply(owner, t.id);
    await settleJobs(inst);
    const ours = raws.filter((r) => r.includes('gmail.target@example.com'));
    expect(ours).toHaveLength(1);
    const parsed = await PostalMime.parse(ours[0] ?? '');
    expect(parsed.messageId).toBe(`<${message.email?.messageId ?? ''}>`);
    expect(parsed.subject).toBe(`Re: Order arrived damaged [#${String(t.number)}]`);
    expect(parsed.from?.address).toBe('resolve.support.demo@gmail.com');
    expect(parsed.from?.name).toBe('Support via Resolve');
    expect(parsed.replyTo?.[0]?.address).toMatch(
      new RegExp(`^resolve\\.support\\.demo\\+${channel.addressKey}\\.[a-f0-9]{24}@gmail\\.com$`),
    );
    expect(parsed.headers.find((h) => h.key === 'x-resolve-mailer')?.value).toBe('resolve');
    expect(await delivery(owner, t.id)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('dead-letters a message Gmail refuses (400) at once, without retries', async () => {
    const owner = await createUser(accounts);
    const t = await createTicket(inst, owner);
    sendScript = [
      (res) => {
        json(res, 400, { error: { code: 400, errors: [{ reason: 'invalidArgument' }] } });
      },
    ];
    const message = await reply(owner, t.id);
    await settleJobs(inst, { followRetries: false });
    expect(await job(owner, message.id)).toMatchObject({ status: 'dead', attempts: 1 });
    expect(await delivery(owner, t.id)).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastError: 'mail delivery failed: Gmail API 400 invalidArgument',
    });
    expect(raws).toHaveLength(1);
  });

  it('keeps a transient failure queued for the job retry, then delivers it', async () => {
    const owner = await createUser(accounts);
    const t = await createTicket(inst, owner);
    const unavailable: Reply = (res) => {
      json(res, 503, { error: { code: 503, status: 'UNAVAILABLE' } });
    };
    sendScript = [unavailable, unavailable, unavailable];
    const message = await reply(owner, t.id);
    await settleJobs(inst, { followRetries: false });
    expect(await job(owner, message.id)).toMatchObject({ status: 'queued', attempts: 1 });
    expect(await delivery(owner, t.id)).toMatchObject({
      status: 'queued',
      lastError: 'mail delivery failed: Gmail API 503 UNAVAILABLE',
    });
    await settleJobs(inst);
    expect(await delivery(owner, t.id)).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('defers a reply hitting Gmail’s sending limit until the advised time, spending no attempt', async () => {
    const owner = await createUser(accounts);
    const t = await createTicket(inst, owner);
    sendScript = [
      (res) => {
        json(
          res,
          429,
          { error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } },
          { 'retry-after': '7200' },
        );
      },
    ];
    const message = await reply(owner, t.id);
    await settleJobs(inst, { followRetries: false });
    const d = await delivery(owner, t.id);
    expect(d).toMatchObject({ status: 'queued', attempts: 0 });
    expect(d?.lastError).toMatch(/^waiting for mail budget \(provider\) until /);
    const deferred = await runAsSystem('test: deferred job', () =>
      inst.api.ticketing.queue.model
        .findOne({ type: 'mail.send', 'payload.messageId': message.id, status: 'queued' })
        .lean(),
    );
    const waitMs = (deferred?.runAt.getTime() ?? 0) - Date.now();
    expect(waitMs).toBeGreaterThan(7_100_000);
    expect(waitMs).toBeLessThan(7_200_000 + 5 * 60_000 + 60_000);
  });

  const deferredJob = (messageId: string) =>
    runAsSystem('test: deferred job', () =>
      inst.api.ticketing.queue.model
        .findOne({ type: 'mail.send', 'payload.messageId': messageId, status: 'queued' })
        .lean(),
    );

  it('defers a plain 429 (no reset time) by an hour instead of spending attempts', async () => {
    const owner = await createUser(accounts);
    const t = await createTicket(inst, owner);
    const limited: Reply = (res) => {
      json(res, 429, { error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } });
    };
    sendScript = [limited, limited, limited];
    const message = await reply(owner, t.id);
    await settleJobs(inst, { followRetries: false });
    const d = await delivery(owner, t.id);
    expect(d).toMatchObject({ status: 'queued', attempts: 0 });
    expect(d?.lastError).toMatch(/^waiting for mail budget \(provider\) until /);
    const waitMs = ((await deferredJob(message.id))?.runAt.getTime() ?? 0) - Date.now();
    expect(waitMs).toBeGreaterThan(3_500_000);
    expect(waitMs).toBeLessThan(3_600_000 + 5 * 60_000 + 60_000);
  });

  it('defers replies while Gmail refuses the credentials, never dead-lettering them', async () => {
    const owner = await createUser(accounts);
    const t = await createTicket(inst, owner);
    sendScript = [
      (res) => {
        json(res, 403, { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } });
      },
    ];
    const message = await reply(owner, t.id);
    await settleJobs(inst, { followRetries: false });
    const d = await delivery(owner, t.id);
    expect(d).toMatchObject({ status: 'queued', attempts: 0 });
    expect(d?.lastError).toMatch(/^mail transport credentials refused; retrying at /);
    expect(raws).toHaveLength(1);
    const waitMs = ((await deferredJob(message.id))?.runAt.getTime() ?? 0) - Date.now();
    expect(waitMs).toBeGreaterThan(14 * 60_000);
    expect(waitMs).toBeLessThan(20 * 60_000 + 60_000);
    // The original job finished without counting as a failure.
    expect(await job(owner, message.id)).toMatchObject({ status: 'done' });
  });
});
