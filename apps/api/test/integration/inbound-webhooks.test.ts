/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { createHash, createHmac } from 'node:crypto';
import { ticketDetailResponseSchema, ticketListResponseSchema } from '@resolve/shared';
import request from 'supertest';
import { ticketingModels } from '../../src/infra/mongo/models/ticketing.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import {
  createChannel,
  settleJobs,
  startTicketingInstance,
  ticketMails,
  type CreatedChannel,
  type TicketingInstance,
} from '../helpers/ticketing.js';

let stores: Stores;
let inst: TicketingInstance;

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
});

const MAILGUN_KEY = 'key-0123456789abcdef0123456789abcdef';
let seq = 0;
const msgId = () => `m${String(Date.now())}.${String(++seq)}@mail.example.com`;
const basic = (c: CreatedChannel) =>
  `Basic ${Buffer.from(`${c.basicAuth?.username ?? ''}:${c.basicAuth?.password ?? ''}`).toString('base64')}`;

function postmarkBody(over: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return {
    MessageID: `pm-${String(++seq)}`,
    FromFull: { Email: 'Ann.Customer@Example.com', Name: 'Ann' },
    ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
    Subject: 'Where is my order?',
    TextBody: 'It has been two weeks.',
    HtmlBody:
      '<p>It has been <b>two</b> weeks.<script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">x</a></p>',
    Headers: Object.entries({ 'Message-ID': `<${msgId()}>`, ...headers }).map(([Name, Value]) => ({
      Name,
      Value,
    })),
    Attachments: [
      {
        Name: 'photo.txt',
        Content: Buffer.from('hello').toString('base64'),
        ContentType: 'text/plain',
        ContentLength: 5,
      },
    ],
    ...over,
  };
}

async function tickets(owner: TestUser) {
  return ticketListResponseSchema.parse(
    (
      await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}/tickets?limit=100`)
        .set(bearer(owner.accessToken))
    ).body,
  ).tickets;
}

function postmark(c: CreatedChannel, body: unknown, auth = basic(c)) {
  return request(inst.app)
    .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
    .set('Authorization', auth)
    .send(body as object);
}

describe('Postmark webhook', () => {
  it('creates a ticket with sanitised HTML and attachment metadata; duplicates are idempotent', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const body = postmarkBody();
    const first = await postmark(c, body);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: 'accepted' });
    const second = await postmark(c, body);
    expect(second.body).toEqual({ status: 'duplicate' });
    const list = await tickets(owner);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      channel: 'email',
      subject: 'Where is my order?',
      status: 'open',
    });
    expect(list[0]?.customer.email).toBe('ann.customer@example.com');
    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets/${list[0]?.id ?? ''}`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    const m = detail.messages[0];
    expect(m?.html).not.toMatch(/script|onerror|<img|javascript:/i);
    expect(m?.html).toContain('<b>two</b>');
    expect(m?.text).toBe('It has been two weeks.');
    expect(m?.attachments).toEqual([
      { name: 'photo.txt', size: 5, contentType: 'text/plain', sha256: sha256Hex('hello') },
    ]);
  });

  it('authenticates before reading the body: wrong/unknown route key, wrong basic auth, wrong provider', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const garbage = '{"not json';
    const unknownKey = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${'A'.repeat(43)}`)
      .set('Content-Type', 'application/json')
      .set('Authorization', basic(c))
      .send(garbage);
    expect(unknownKey.status).toBe(401); // a parsed body would have been a 400
    const malformedKey = await request(inst.app)
      .post(`${API}/inbound/email/postmark/short`)
      .send({});
    expect(malformedKey.status).toBe(401);
    expect(
      (
        await request(inst.app)
          .post(`${API}/inbound/email/smtp2go/${c.routeKey ?? ''}`)
          .send({})
      ).status,
    ).toBe(404);
    const noAuth = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
      .set('Content-Type', 'application/json')
      .send(garbage);
    expect(noAuth.status).toBe(401);
    const badAuth = await postmark(
      c,
      garbage,
      `Basic ${Buffer.from(`${c.basicAuth?.username ?? ''}:wrong`).toString('base64')}`,
    );
    expect(badAuth.status).toBe(401);
    const wrongProvider = await request(inst.app)
      .post(`${API}/inbound/email/mailgun/${c.routeKey ?? ''}`)
      .type('form')
      .send({ timestamp: '1', token: 't', signature: 's' });
    expect(wrongProvider.status).toBe(401);
    const malformed = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
      .set('Authorization', basic(c))
      .set('Content-Type', 'application/json')
      .send(garbage);
    expect(malformed.status).toBe(400);
    expect(await tickets(owner)).toHaveLength(0);
  });

  it('rejects oversized payloads with 413', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const big = JSON.stringify(postmarkBody({ TextBody: 'x'.repeat(10 * 1024 * 1024 + 10) }));
    const res = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
      .set('Authorization', basic(c))
      .set('Content-Type', 'application/json')
      .send(big);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('threads a customer reply onto the ticket by In-Reply-To and reopens it', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    await postmark(c, postmarkBody());
    const [t] = await tickets(owner);
    if (!t) throw new Error('fixture');
    const reply = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'Shipped today.' });
    const outboundId = reply.body.message.email.messageId as string;
    await settleJobs(inst);
    expect(ticketMails(inst, 'ann.customer@example.com').at(-1)?.threading?.messageId).toBe(
      outboundId,
    );
    const customerReply = postmarkBody(
      { Subject: 'Re: Where is my order?', TextBody: 'Thanks!' },
      {
        'In-Reply-To': `<${outboundId}>`,
        References: `<${outboundId}>`,
        // Postmark's SPF verdict for the sender (aligned envelope-from): verified, so it threads.
        'Received-SPF':
          'Pass (sender SPF authorized) identity=mailfrom; client-ip=192.0.2.1; envelope-from=ann.customer@example.com',
      },
    );
    expect((await postmark(c, customerReply)).body.status).toBe('accepted');
    const list = await tickets(owner);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      status: 'open',
      counts: { inbound: 2, outbound: 1, notes: 0 },
    });
  });

  it('ignores bounces, auto-replies and our own mail (loops), still idempotently', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const bounce = postmarkBody({
      FromFull: { Email: 'MAILER-DAEMON@mx.example.com', Name: 'Mail Delivery' },
    });
    const ooo = postmarkBody({}, { 'Auto-Submitted': 'auto-replied' });
    const ooo2 = postmarkBody({ Subject: 'Out of Office: back Monday' });
    const loop = postmarkBody({
      FromFull: { Email: 'resolve.support.demo@gmail.com', Name: 'Resolve' },
    });
    const marker = postmarkBody({}, { 'X-Resolve-Mailer': 'resolve' });
    for (const b of [bounce, ooo, ooo2, loop, marker]) {
      expect((await postmark(c, b)).body.status).toBe('ignored');
    }
    expect((await postmark(c, bounce)).body.status).toBe('duplicate');
    expect(await tickets(owner)).toHaveLength(0);
  });
});

describe('Mailgun webhook', () => {
  function signed(ts: number, token: string, key = MAILGUN_KEY) {
    return {
      timestamp: String(ts),
      token,
      signature: createHmac('sha256', key)
        .update(String(ts) + token)
        .digest('hex'),
    };
  }
  function mail(over: Record<string, string> = {}) {
    return {
      sender: 'bob@example.org',
      from: 'Bob <bob@example.org>',
      recipient: 'support@mg.example.com',
      subject: 'Invoice question',
      'body-plain': 'Why was I charged twice?',
      'message-headers': JSON.stringify([
        ['Message-Id', `<${msgId()}>`],
        ['Subject', 'Invoice question'],
      ]),
      ...over,
    };
  }

  it('verifies the HMAC signature, the 5-minute window and the token replay cache', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, {
      webhookProvider: 'mailgun',
      mailgunSigningKey: MAILGUN_KEY,
    });
    const url = `${API}/inbound/email/mailgun/${c.routeKey ?? ''}`;
    const now = Math.floor(inst.clock.now().getTime() / 1000);
    const ok = { ...mail(), ...signed(now, `tok-${String(++seq)}-aaaaaaaaaaaaaaaaaaaa`) };
    const res = await request(inst.app).post(url).type('form').send(ok);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');
    const replay = await request(inst.app)
      .post(url)
      .type('form')
      .send({ ...ok, 'message-headers': JSON.stringify([['Message-Id', `<${msgId()}>`]]) });
    expect(replay.status).toBe(401);
    const bad = {
      ...mail(),
      ...signed(now, 'tok-bad-signature-0000000000', 'other-key-0123456789abcdef'),
    };
    expect((await request(inst.app).post(url).type('form').send(bad)).status).toBe(401);
    const stale = { ...mail(), ...signed(now - 301, 'tok-stale-00000000000000000000') };
    expect((await request(inst.app).post(url).type('form').send(stale)).status).toBe(401);
    const multipart = await request(inst.app)
      .post(url)
      .field({ ...mail(), ...signed(now, 'tok-multipart-000000000000000000') })
      .attach('attachment-1', Buffer.from('%PDF-1.4 fake'), {
        filename: 'invoice.pdf',
        contentType: 'application/pdf',
      });
    expect(multipart.status).toBe(200);
    expect(await tickets(owner)).toHaveLength(2);
  });
});

describe('SendGrid Inbound Parse', () => {
  it('accepts parsed-field and raw-MIME posts, with optional basic auth', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'sendgrid', basicAuth: true });
    const url = `${API}/inbound/email/sendgrid/${c.routeKey ?? ''}`;
    const fields = await request(inst.app)
      .post(url)
      .set('Authorization', basic(c))
      .field('from', 'Dana <dana@example.net>')
      .field('to', 'support@parse.example.com')
      .field('subject', 'Password reset not arriving')
      .field('text', 'I tried three times.')
      .field('headers', `Message-ID: <${msgId()}>\r\nSubject: Password reset not arriving`)
      .field(
        'envelope',
        JSON.stringify({ to: ['support@parse.example.com'], from: 'dana@example.net' }),
      )
      .attach('attachment1', Buffer.from('screenshot'), {
        filename: 'shot.png',
        contentType: 'image/png',
      });
    expect(fields.status).toBe(200);
    const raw = [
      'From: Eve <eve@example.net>',
      'To: support@parse.example.com',
      'Subject: Raw mode',
      `Message-ID: <${msgId()}>`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Sent in raw mode.',
    ].join('\r\n');
    const rawRes = await request(inst.app)
      .post(url)
      .set('Authorization', basic(c))
      .field('email', raw);
    expect(rawRes.status).toBe(200);
    const unauth = await request(inst.app).post(url).field('from', 'x@y.z');
    expect(unauth.status).toBe(401);
    const list = await tickets(owner);
    expect(list.map((t) => t.subject).sort()).toEqual(['Password reset not arriving', 'Raw mode']);
  });
});

function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

describe('inbound flood caps (Phase 3 review M2)', () => {
  it('caps per workspace and per sender domain; overflow is quarantined, not ticketed', async () => {
    const local = startTicketingInstance(stores, {
      ticketing: { inboundLimits: { perWorkspaceHour: 5, perDomainHour: 3 } },
    });
    try {
      const owner = await createUser(inst);
      const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
      const send = (from: string) =>
        request(local.app)
          .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
          .set('Authorization', basic(c))
          .send(postmarkBody({ FromFull: { Email: from, Name: '' } }));
      const statuses: string[] = [];
      for (let i = 0; i < 4; i++)
        statuses.push(String((await send(`s${String(i)}@flood.example`)).body.status));
      expect(statuses).toEqual(['accepted', 'accepted', 'accepted', 'throttled']); // domain cap 3
      for (let i = 0; i < 4; i++)
        statuses.push(String((await send(`u${String(i)}@d${String(i)}.example`)).body.status));
      expect(statuses.slice(4)).toEqual(['accepted', 'accepted', 'throttled', 'throttled']); // workspace 5/h
      expect(await tickets(owner)).toHaveLength(5);
      const held = await runAsSystem('test: quarantine', () =>
        ticketingModels(stores.mongo.connection).quarantine.countDocuments({
          routedWorkspaceId: owner.workspaceId,
          reason: 'throttled',
        }),
      );
      expect(held).toBe(3);
    } finally {
      await local.api.stop();
    }
  });

  it('an unauthenticated Postmark reply never continues the conversation (review M1)', async () => {
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const first = postmarkBody();
    await postmark(c, first);
    const firstId = (first.Headers.find((h) => h.Name === 'Message-ID')?.Value ?? '').replace(
      /[<>]/g,
      '',
    );
    const spoof = postmarkBody(
      { Subject: 'Re: Where is my order?' },
      { 'In-Reply-To': `<${firstId}>` },
    );
    expect((await postmark(c, spoof)).body.status).toBe('accepted');
    const list = await tickets(owner);
    expect(list).toHaveLength(2);
    expect(list.find((t) => t.unverifiedSender && t.subject.startsWith('Re:'))).toBeDefined();
  });
});
