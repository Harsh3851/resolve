/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  addMember,
  bearer,
  createUser,
  eventually,
  readOutbox,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { ControlledEmbeddings, HashEmbeddings } from '../helpers/kb-harness.js';
import { createMongoQuotaStore } from '../../src/infra/mongo/quota-store.js';
import type { QuotaStore } from '../../src/infra/quota/quota-store.js';
import { startTicketingInstance, type TicketingInstance } from '../helpers/ticketing.js';
import type { CustomerMessageEvent } from '../../src/modules/tickets/service.js';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';

/**
 * Phase 7 chat widget: the public API from customers' sites (origin enforcement, visitor tokens,
 * identity verification, isolation, abuse limits, KB suggestions, XSS) and the agent side
 * (replies without mail, internal notes never visible, typing, live stream).
 */

const SHOP = 'https://shop.example';
const OTHER_SHOP = 'https://other-shop.example';
const EVIL = 'https://evil.example';

let stores: Stores;
let inst: TicketingInstance;
let server: Server;
let base = '';
let owner: TestUser;
let other: TestUser;
let key = '';
let otherKey = '';
let ipCounter = 0;
const embeddings = new ControlledEmbeddings(new HashEmbeddings());
const triageCalls: CustomerMessageEvent[] = [];
let quotas: QuotaStore;
/** Makes the AI triage reservation throw (review L3: a store outage mid-send). */
let failTriageReserve = false;
const nextIp = () => `198.51.100.${String((++ipCounter % 250) + 1)}`;

const w = (path: string) => `${API}/widget${path}`;
/** An expiring identity signature, as the company's backend mints it on every page view. */
function signedIdentity(secret: string, email: string, clock: { now(): Date }) {
  const expires = Math.floor(clock.now().getTime() / 1000) + 3_600;
  const signature = createHmac('sha256', secret)
    .update(`${email}|${String(expires)}`)
    .digest('hex');
  return { email, expires, signature };
}
const settingsPath = (ws: string) => `${API}/workspaces/${ws}/widget`;

async function enable(user: TestUser, body: Record<string, unknown> = {}): Promise<any> {
  const res = await request(inst.app)
    .patch(settingsPath(user.workspaceId))
    .set(bearer(user.accessToken))
    .send({ enabled: true, allowedOrigins: [SHOP, OTHER_SHOP], ...body });
  expect(res.status).toBe(200);
  return res.body;
}

async function session(
  k = key,
  opts: { origin?: string; ip?: string; body?: Record<string, unknown> } = {},
): Promise<{ token: string; visitorId: string; body: any }> {
  const res = await request(inst.app)
    .post(w('/sessions'))
    .set('Origin', opts.origin ?? SHOP)
    .set('X-Forwarded-For', opts.ip ?? nextIp())
    .send({ key: k, ...opts.body });
  if (res.status !== 201) throw new Error(`session: ${String(res.status)} ${res.text}`);
  return { token: res.body.token, visitorId: res.body.visitorId, body: res.body };
}

const asVisitor = (token: string, origin = SHOP) => ({
  Authorization: `Bearer ${token}`,
  Origin: origin,
});

async function send(token: string, text: string, ip = nextIp()) {
  return request(inst.app)
    .post(w('/messages'))
    .set(asVisitor(token))
    .set('X-Forwarded-For', ip)
    .send({ text });
}

/** Reads SSE frames from the real HTTP server until `until` matches or the timeout. */
async function openStream(token: string, origin = SHOP) {
  const controller = new AbortController();
  const res = await fetch(`${base}${w('/stream')}`, {
    headers: { Authorization: `Bearer ${token}`, Origin: origin },
    signal: controller.signal,
  });
  const frames: { event: string; data: any }[] = [];
  let buffer = '';
  const reader = res.body?.getReader();
  const pump = (async () => {
    if (!reader) return;
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const event = /^event: (.+)$/m.exec(raw)?.[1];
        const data = /^data: (.+)$/m.exec(raw)?.[1];
        if (event) frames.push({ event, data: data ? JSON.parse(data) : null });
      }
    }
  })();
  return {
    status: res.status,
    headers: res.headers,
    frames,
    close: async () => {
      controller.abort();
      await pump;
    },
  };
}

beforeAll(async () => {
  stores = await startStores();
  const real = createMongoQuotaStore(stores.mongo.connection);
  quotas = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'reserve') {
        return (key: string, windowMs: number, limit: number, now?: number) =>
          failTriageReserve && key.startsWith('wai:ws:')
            ? Promise.reject(new Error('quota store unavailable'))
            : target.reserve(key, windowMs, limit, now);
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  inst = startTicketingInstance(stores, {
    trustProxy: true,
    quotas,
    kb: { embeddings },
    // Records the AI triage hook instead of enqueueing jobs (review H1 assertions).
    ticketing: {
      onCustomerMessage: (_tx, e) => {
        triageCalls.push(e);
      },
    },
    widget: {
      // Most suites come from one /24 (198.51.100.x); prefix and network caps are tested with
      // a tight second instance below.
      limits: {
        messagesPerVisitorMinute: 5,
        sessionsPerIpHour: 4,
        sessionsPerNetworkHour: 100_000,
        conversationsPerIpHour: 1_000,
        conversationsPerNetworkHour: 100_000,
        conversationsPerPrefixDay: 100_000,
        messagesPerNetworkTenMinutes: 100_000,
        messagesPerPrefixDay: 100_000,
        typingIntervalMs: 1_000,
      },
      streamLimits: { perVisitor: 2, heartbeatMs: 200 },
    },
  });
  await inst.api.init();
  server = inst.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  owner = await createUser(inst);
  other = await createUser(inst);
  key = (await enable(owner)).publicKey;
  otherKey = (await enable(other)).publicKey;
}, 180_000);

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await inst.api.stop();
  await stopStores(stores);
});

describe('dashboard settings', () => {
  it('starts disabled with defaults; enabling creates a key bound to the workspace', async () => {
    const fresh = await createUser(inst);
    const before = await request(inst.app)
      .get(settingsPath(fresh.workspaceId))
      .set(bearer(fresh.accessToken));
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ enabled: false, publicKey: null, allowedOrigins: [] });
    const after = await enable(fresh);
    expect(after.publicKey).toMatch(new RegExp(`^rs_pk_${fresh.workspaceId}_[A-Za-z0-9_-]{22}$`));
  });

  it('validates origins (no paths, wildcards or plain http) and colours (VAL)', async () => {
    for (const bad of [
      { allowedOrigins: ['https://shop.example/path'] },
      { allowedOrigins: ['https://*.example.com'] },
      { allowedOrigins: ['http://shop.example'] },
      { accentColor: 'red' },
      { greeting: 'hi\u0007' },
    ]) {
      const res = await request(inst.app)
        .patch(settingsPath(owner.workspaceId))
        .set(bearer(owner.accessToken))
        .send(bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('only owners and admins manage the widget (RBAC); other workspaces get 404 (XT)', async () => {
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const res = await request(inst.app)
      .get(settingsPath(owner.workspaceId))
      .set(bearer(agent.accessToken));
    expect(res.status).toBe(403);
    const xt = await request(inst.app)
      .get(settingsPath(owner.workspaceId))
      .set(bearer(other.accessToken));
    expect(xt.status).toBe(404);
  });

  it('identity verification cannot be turned on without a secret; the secret is shown once', async () => {
    const fresh = await createUser(inst);
    await enable(fresh);
    const refused = await request(inst.app)
      .patch(settingsPath(fresh.workspaceId))
      .set(bearer(fresh.accessToken))
      .send({ identityMode: 'required' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.reason).toBe('IDENTITY_SECRET_MISSING');
    const secret = await request(inst.app)
      .post(`${settingsPath(fresh.workspaceId)}/identity-secret/rotate`)
      .set(bearer(fresh.accessToken));
    expect(secret.status).toBe(200);
    expect(secret.body.secret).toMatch(/^rs_wis_/);
    const read = await request(inst.app)
      .get(settingsPath(fresh.workspaceId))
      .set(bearer(fresh.accessToken));
    expect(JSON.stringify(read.body)).not.toContain(secret.body.secret);
    expect(read.body.identity.secretSet).toBe(true);
  });
});

describe('origin enforcement', () => {
  it('serves the public config only to allowed origins', async () => {
    const ok = await request(inst.app).get(w('/config')).query({ key }).set('Origin', SHOP);
    expect(ok.status).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBe(SHOP);
    expect(ok.headers['access-control-allow-credentials']).toBeUndefined();
    expect(ok.body).toMatchObject({ title: 'Support', identityMode: 'off' });
    const evil = await request(inst.app).get(w('/config')).query({ key }).set('Origin', EVIL);
    expect(evil.status).toBe(403);
    expect(evil.body.error.reason).toBe('ORIGIN_NOT_ALLOWED');
    const none = await request(inst.app).get(w('/config')).query({ key });
    expect(none.status).toBe(403);
  });

  it('answers preflights for any origin without granting credentials', async () => {
    const res = await request(inst.app)
      .options(w('/sessions'))
      .set('Origin', EVIL)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,authorization');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers']).toContain('Authorization');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('refuses sessions from an unlisted origin and tokens used from another origin', async () => {
    const evil = await request(inst.app).post(w('/sessions')).set('Origin', EVIL).send({ key });
    expect(evil.status).toBe(403);
    const v = await session();
    const elsewhere = await request(inst.app)
      .get(w('/conversation'))
      .set(asVisitor(v.token, OTHER_SHOP));
    expect(elsewhere.status).toBe(403);
    const own = await request(inst.app).get(w('/conversation')).set(asVisitor(v.token));
    expect(own.status).toBe(200);
  });

  it('removing an origin ends its sessions', async () => {
    const fresh = await createUser(inst);
    const k = (await enable(fresh)).publicKey;
    const v = await session(k, { origin: OTHER_SHOP });
    await request(inst.app)
      .patch(settingsPath(fresh.workspaceId))
      .set(bearer(fresh.accessToken))
      .send({ allowedOrigins: [SHOP] });
    const res = await request(inst.app).get(w('/conversation')).set(asVisitor(v.token, OTHER_SHOP));
    expect(res.status).toBe(403);
  });

  it('unknown, malformed or other-workspace keys are refused', async () => {
    const forged = key.replace(/_[A-Za-z0-9_-]{22}$/, '_AAAAAAAAAAAAAAAAAAAAAA');
    const unknown = await request(inst.app)
      .get(w('/config'))
      .query({ key: forged })
      .set('Origin', SHOP);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.reason).toBe('WIDGET_DISABLED');
    const malformed = await request(inst.app)
      .get(w('/config'))
      .query({ key: 'rs_pk_nope' })
      .set('Origin', SHOP);
    expect(malformed.status).toBe(400);
    // Another workspace's key carries its own workspace id: it never resolves to this one.
    const cross = otherKey.replace(other.workspaceId, owner.workspaceId);
    const res = await request(inst.app).get(w('/config')).query({ key: cross }).set('Origin', SHOP);
    expect(res.status).toBe(404);
  });
});

describe('visitor tokens', () => {
  it('rejects tampered, forged, truncated and missing tokens', async () => {
    const a = await session();
    const b = await session();
    const [, payloadA, sigA] = a.token.split('.');
    const [, payloadB] = b.token.split('.');
    const swapped = `v1.${payloadB ?? ''}.${sigA ?? ''}`;
    const edited = Buffer.from(payloadA ?? '', 'base64url')
      .toString()
      .replace(/"tv":\d+/, '"tv":99');
    const forged = `v1.${Buffer.from(edited).toString('base64url')}.${sigA ?? ''}`;
    for (const token of [swapped, forged, `${a.token}x`, 'v1.e30.abc', '']) {
      const res = await request(inst.app).get(w('/conversation')).set(asVisitor(token));
      expect(res.status).toBe(401);
    }
  });

  it('expires after 1 h; refresh rotates the token within the 24 h grace, then never', async () => {
    const v = await session();
    inst.clock.advance(61 * 60_000);
    const expired = await request(inst.app).get(w('/conversation')).set(asVisitor(v.token));
    expect(expired.status).toBe(401);
    const refreshed = await request(inst.app).post(w('/sessions/refresh')).set(asVisitor(v.token));
    expect(refreshed.status).toBe(200);
    // The old token's version is gone: replaying it (even to refresh) fails.
    const replay = await request(inst.app).post(w('/sessions/refresh')).set(asVisitor(v.token));
    expect(replay.status).toBe(401);
    const fresh = await request(inst.app)
      .get(w('/conversation'))
      .set(asVisitor(refreshed.body.token));
    expect(fresh.status).toBe(200);
    inst.clock.advance(26 * 3_600_000);
    const late = await request(inst.app)
      .post(w('/sessions/refresh'))
      .set(asVisitor(refreshed.body.token));
    expect(late.status).toBe(401);
  });

  it('rotating the key (revocation) ends every session and retires the old key', async () => {
    const fresh = await createUser(inst);
    const k = (await enable(fresh)).publicKey;
    const v = await session(k);
    const rotated = await request(inst.app)
      .post(`${settingsPath(fresh.workspaceId)}/key/rotate`)
      .set(bearer(fresh.accessToken));
    expect(rotated.status).toBe(200);
    expect(rotated.body.publicKey).not.toBe(k);
    expect((await request(inst.app).get(w('/conversation')).set(asVisitor(v.token))).status).toBe(
      401,
    );
    const old = await request(inst.app).get(w('/config')).query({ key: k }).set('Origin', SHOP);
    expect(old.status).toBe(404);
    // Disabling the widget does the same.
    const next = await session(rotated.body.publicKey);
    await request(inst.app)
      .patch(settingsPath(fresh.workspaceId))
      .set(bearer(fresh.accessToken))
      .send({ enabled: false });
    expect(
      (await request(inst.app).get(w('/conversation')).set(asVisitor(next.token))).status,
    ).toBe(401);
  });

  it('widget credentials never work on dashboard routes', async () => {
    const v = await session();
    for (const token of [v.token, key]) {
      const res = await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}/tickets`)
        .set(bearer(token));
      expect(res.status).toBe(401);
    }
  });
});

describe('identity verification', () => {
  let ws: TestUser;
  let k = '';
  let secret = '';
  const sign = (email: string, s = secret) => signedIdentity(s, email, inst.clock);

  beforeAll(async () => {
    ws = await createUser(inst);
    k = (await enable(ws)).publicKey;
    const res = await request(inst.app)
      .post(`${settingsPath(ws.workspaceId)}/identity-secret/rotate`)
      .set(bearer(ws.accessToken));
    secret = res.body.secret;
    await request(inst.app)
      .patch(settingsPath(ws.workspaceId))
      .set(bearer(ws.accessToken))
      .send({ identityMode: 'required' });
  });

  const start = (body: Record<string, unknown>) =>
    request(inst.app)
      .post(w('/sessions'))
      .set('Origin', SHOP)
      .set('X-Forwarded-For', nextIp())
      .send({ key: k, ...body });

  it('required mode refuses anonymous visitors', async () => {
    const res = await start({});
    expect(res.status).toBe(401);
    expect(res.body.error.reason).toBe('IDENTITY_REQUIRED');
  });

  it('forged signatures are refused: wrong secret, other email, garbage', async () => {
    const email = 'priya@customer.example';
    const good = sign(email);
    for (const identity of [
      sign(email, 'rs_wis_not-the-secret'),
      { ...sign('someone.else@customer.example'), email },
      { ...good, signature: good.signature.replace(/^./, (c) => (c === '0' ? '1' : '0')) },
      // The signature covers the expiry: moving it invalidates the signature.
      { ...good, expires: good.expires + 60 },
    ]) {
      const res = await start({ identity });
      expect(res.status).toBe(401);
      expect(res.body.error.reason).toBe('IDENTITY_INVALID');
    }
  });

  it('a valid signature makes the verified email the ticket customer', async () => {
    const email = 'priya@customer.example';
    const res = await start({ identity: { ...sign(email), name: 'Priya' } });
    expect(res.status).toBe(201);
    expect(res.body.identity).toEqual({ email, verified: true });
    const sent = await send(res.body.token, 'Where is my order?');
    expect(sent.status).toBe(201);
    const t = await request(inst.app)
      .get(`${API}/workspaces/${ws.workspaceId}/tickets/${sent.body.conversation.id}`)
      .set(bearer(ws.accessToken));
    expect(t.body.ticket.customer).toMatchObject({ email, name: 'Priya' });
    expect(t.body.ticket.channel).toBe('widget');
  });

  it('a failing triage reservation gives back every unit taken before it (review L3)', async () => {
    const res = await start({ identity: sign('outage@customer.example') });
    expect(res.status).toBe(201);
    const keys = [`wmsg:ws:${ws.workspaceId}`, `wconv:ws:${ws.workspaceId}`];
    const peek = () => Promise.all(keys.map((k) => quotas.peek(k, 86_400_000)));
    const before = await peek();
    failTriageReserve = true;
    try {
      expect((await send(res.body.token, 'Where is my order?')).status).toBe(500);
    } finally {
      failTriageReserve = false;
    }
    expect(await peek()).toEqual(before);
    // Nothing was committed: the next message opens the conversation normally.
    const sent = await send(res.body.token, 'Where is my order?');
    expect(sent.status).toBe(201);
    expect(await peek()).toEqual(before.map((n) => n + 1));
  });

  it('a rotated secret invalidates old signatures', async () => {
    const email = 'old@customer.example';
    const oldSig = sign(email);
    const res = await request(inst.app)
      .post(`${settingsPath(ws.workspaceId)}/identity-secret/rotate`)
      .set(bearer(ws.accessToken));
    secret = res.body.secret;
    expect((await start({ identity: oldSig })).status).toBe(401);
    expect((await start({ identity: sign(email) })).status).toBe(201);
  });

  it('with identity verification off, a claimed email is ignored (no impersonation)', async () => {
    const v = await session(key, {
      body: { identity: { email: 'ceo@victim.example', signature: 'a'.repeat(64) } },
    });
    expect(v.body.identity).toEqual({ email: null, verified: false });
    const sent = await send(v.token, 'hello');
    const t = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/tickets/${sent.body.conversation.id}`)
      .set(bearer(owner.accessToken));
    expect(t.body.ticket.customer.email).toMatch(/^visitor-[0-9a-z]{26}@widget\.invalid$/);
  });
});

describe('conversations, isolation and XSS', () => {
  it('the first message opens a widget ticket visible in the dashboard inbox', async () => {
    const v = await session(key, { body: { name: 'Asha' } });
    const sent = await send(v.token, 'My parcel never arrived\nOrder 1234');
    expect(sent.status).toBe(201);
    expect(sent.body.conversation.status).toBe('open');
    const list = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/tickets`)
      .query({ channel: 'widget' })
      .set(bearer(owner.accessToken));
    const t = list.body.tickets.find((x: any) => x.id === sent.body.conversation.id);
    expect(t).toMatchObject({ subject: 'My parcel never arrived', channel: 'widget' });
    expect(t.customer.name).toBe('Asha');
  });

  it("visitor A never sees B's conversation; workspace B never sees A's (XT)", async () => {
    const a = await session();
    const b = await session();
    const sentA = await send(a.token, 'secret order details for A');
    expect(sentA.status).toBe(201);
    const convB = await request(inst.app).get(w('/conversation')).set(asVisitor(b.token));
    expect(convB.body).toEqual({ conversation: null, messages: [] });
    const afterB = await request(inst.app)
      .get(w('/messages'))
      .query({ after: sentA.body.message.id })
      .set(asVisitor(b.token));
    expect(afterB.body.messages).toEqual([]);
    // Another workspace's visitor, and its members, cannot reach the ticket either.
    const otherVisitor = await session(otherKey);
    const xt = await request(inst.app).get(w('/conversation')).set(asVisitor(otherVisitor.token));
    expect(xt.body.conversation).toBeNull();
    const member = await request(inst.app)
      .get(`${API}/workspaces/${other.workspaceId}/tickets/${sentA.body.conversation.id}`)
      .set(bearer(other.accessToken));
    expect(member.status).toBe(404);
  });

  it('stores markup as plain text and never returns HTML to the widget', async () => {
    const v = await session();
    const payload =
      '<script>alert(1)</script><img src=x onerror=alert(2)> [x](javascript:alert(3))';
    const sent = await send(v.token, payload);
    expect(sent.status).toBe(201);
    expect(sent.body.message.text).toBe(payload);
    expect(sent.body.message).not.toHaveProperty('html');
    const t = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/tickets/${sent.body.conversation.id}`)
      .set(bearer(owner.accessToken));
    const msg = t.body.messages.find((m: any) => m.id === sent.body.message.id);
    expect(msg.html).toBeNull();
  });

  it('agent replies reach the widget without any mail; internal notes never do', async () => {
    const v = await session();
    const sent = await send(v.token, 'Can you help?');
    const ticketId = sent.body.conversation.id;
    const before = readOutbox(inst.outbox).length;
    const reply = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'Sure, <b>here</b> is the answer', status: 'pending' });
    expect(reply.status).toBe(201);
    expect(reply.body.message.delivery.status).toBe('sent');
    expect(reply.body.message.email).toBeNull();
    const note = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/notes`)
      .set(bearer(owner.accessToken))
      .send({ text: 'INTERNAL: customer is a VIP' });
    expect(note.status).toBe(201);
    const conv = await request(inst.app).get(w('/conversation')).set(asVisitor(v.token));
    expect(conv.body.conversation.status).toBe('pending');
    expect(conv.body.messages.map((m: any) => [m.author, m.text])).toEqual([
      ['visitor', 'Can you help?'],
      ['agent', 'Sure, <b>here</b> is the answer'],
    ]);
    expect(JSON.stringify(conv.body)).not.toContain('INTERNAL');
    const after = await request(inst.app)
      .get(w('/messages'))
      .query({ after: sent.body.message.id })
      .set(asVisitor(v.token));
    expect(after.body.messages).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 300));
    const mails = readOutbox(inst.outbox).slice(before);
    expect(mails.filter((m) => m.tag === 'ticket_reply')).toEqual([]);
  });

  it('a visitor message reopens a resolved conversation; a closed one is refused', async () => {
    const v = await session();
    const sent = await send(v.token, 'first');
    const ticketId = sent.body.conversation.id;
    const patch = (status: string) =>
      request(inst.app)
        .patch(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}`)
        .set(bearer(owner.accessToken))
        .send({ status });
    expect((await patch('resolved')).status).toBe(200);
    const again = await send(v.token, 'still broken');
    expect(again.status).toBe(201);
    expect(again.body.conversation.status).toBe('open');
    expect((await patch('closed')).status).toBe(200);
    const closed = await send(v.token, 'hello?');
    expect(closed.status).toBe(409);
    expect(closed.body.error.reason).toBe('CONVERSATION_CLOSED');
  });
});

describe('abuse limits (RL)', () => {
  it('caps messages per visitor atomically under concurrency', async () => {
    const v = await session();
    expect((await send(v.token, 'opening message')).status).toBe(201);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => send(v.token, `burst ${String(i)}`)),
    );
    const ok = results.filter((r) => r.status === 201).length;
    expect(ok).toBe(4);
    expect(results.filter((r) => r.status === 429)).toHaveLength(6);
  });

  it('caps sessions per IP and workspace', async () => {
    const ip = nextIp();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await request(inst.app)
        .post(w('/sessions'))
        .set('Origin', SHOP)
        .set('X-Forwarded-For', ip)
        .send({ key });
      codes.push(res.status);
    }
    expect(codes).toEqual([201, 201, 201, 201, 429, 429]);
  });

  it('rejects oversized and empty messages (VAL, 413)', async () => {
    const v = await session();
    expect((await send(v.token, '   ')).status).toBe(400);
    expect((await send(v.token, 'x'.repeat(4_001))).status).toBe(400);
    const huge = await request(inst.app)
      .post(w('/messages'))
      .set(asVisitor(v.token))
      .send({ text: 'x'.repeat(20_000) });
    expect(huge.status).toBe(413);
  });
});

describe('KB suggestions', () => {
  let ws: TestUser;
  let k = '';
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    ws = await createUser(inst);
    k = (await enable(ws)).publicKey;
    const make = async (name: string, status: string, visibility: string) => {
      const res = await request(inst.app)
        .post(`${API}/workspaces/${ws.workspaceId}/kb/documents`)
        .set(bearer(ws.accessToken))
        .send({
          title: `Refund policy ${name}`,
          body: `# Refunds\n\nRefund window parcel return label ${name} within thirty days. Open Settings > Billing > Refunds.`,
          status,
          visibility,
        });
      expect(res.status).toBe(201);
      ids[name] = res.body.document.id;
    };
    await make('public', 'published', 'public');
    await make('internal', 'published', 'internal');
    await make('draft', 'draft', 'public');
    await eventually(async () => {
      const docs = await Promise.all(
        Object.values(ids).map((id) =>
          request(inst.app)
            .get(`${API}/workspaces/${ws.workspaceId}/kb/documents/${id}`)
            .set(bearer(ws.accessToken)),
        ),
      );
      await inst.api.kb.runner.idle();
      return docs.every((d) => d.body.index?.state === 'ready' || d.body.status === 'draft');
    }, 120_000);
  }, 180_000);

  it('suggests only published, public articles', async () => {
    const v = await session(k);
    const res = await request(inst.app)
      .get(w('/kb/suggest'))
      .query({
        q: 'refund window parcel return label within thirty days open settings billing refunds',
      })
      .set(asVisitor(v.token));
    expect(res.status).toBe(200);
    const docIds = res.body.suggestions.map((s: any) => s.documentId);
    expect(docIds).toContain(ids['public']);
    expect(docIds).not.toContain(ids['internal']);
    expect(docIds).not.toContain(ids['draft']);
    // The excerpt keeps a ">" that is part of a sentence (production finding F8a).
    const shown = res.body.suggestions.find((s: any) => s.documentId === ids['public']);
    expect(shown.snippet).toBe(
      'Refund window parcel return label public within thirty days. Open Settings > Billing > Refunds.',
    );
  });

  it('opens public articles only; internal and draft ones are 404', async () => {
    const v = await session(k);
    const ok = await request(inst.app)
      .get(w(`/kb/articles/${ids['public'] ?? ''}`))
      .set(asVisitor(v.token));
    expect(ok.status).toBe(200);
    expect(ok.body.title).toBe('Refund policy public');
    for (const id of [ids['internal'], ids['draft'], '0123456789abcdef01234567']) {
      const res = await request(inst.app)
        .get(w(`/kb/articles/${id ?? ''}`))
        .set(asVisitor(v.token));
      expect(res.status).toBe(404);
    }
    // Another workspace's visitor cannot open this workspace's public article (XT).
    const outsider = await session(key);
    const xt = await request(inst.app)
      .get(w(`/kb/articles/${ids['public'] ?? ''}`))
      .set(asVisitor(outsider.token));
    expect(xt.status).toBe(404);
  });

  it('suggestions can be turned off', async () => {
    await request(inst.app)
      .patch(settingsPath(ws.workspaceId))
      .set(bearer(ws.accessToken))
      .send({ kbSuggestions: false });
    const v = await session(k);
    const res = await request(inst.app)
      .get(w('/kb/suggest'))
      .query({ q: 'refund window parcel' })
      .set(asVisitor(v.token));
    expect(res.body.suggestions).toEqual([]);
  });
});

describe('live stream', () => {
  it('delivers replies, status and agent typing for its own conversation only', async () => {
    const v = await session();
    const sent = await send(v.token, 'stream me');
    const ticketId = sent.body.conversation.id;
    const bystander = await session();
    await send(bystander.token, 'other conversation');
    const s = await openStream(v.token);
    const other = await openStream(bystander.token);
    expect(s.status).toBe(200);
    expect(s.headers.get('access-control-allow-origin')).toBe(SHOP);
    await eventually(() => Promise.resolve(s.frames.some((f) => f.event === 'ready')));
    await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/notes`)
      .set(bearer(owner.accessToken))
      .send({ text: 'note that must stay internal' });
    const typing = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/typing`)
      .set(bearer(owner.accessToken));
    expect(typing.status).toBe(202);
    const reply = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'live answer', status: 'resolved' });
    await eventually(
      () =>
        Promise.resolve(s.frames.some((f) => f.event === 'message' && f.data.author === 'agent')),
      5_000,
    );
    await eventually(() => Promise.resolve(s.frames.some((f) => f.event === 'typing')), 5_000);
    await eventually(
      () =>
        Promise.resolve(
          s.frames.some((f) => f.event === 'conversation' && f.data.status === 'resolved'),
        ),
      5_000,
    );
    const messageIds = s.frames.filter((f) => f.event === 'message').map((f) => f.data.id);
    expect(messageIds).toEqual([reply.body.message.id]);
    expect(other.frames.filter((f) => f.event !== 'ready')).toEqual([]);
    await s.close();
    await other.close();
  });

  it('opens live updates only once the visitor has a conversation (review M2)', async () => {
    const v = await session();
    const early = await openStream(v.token);
    expect(early.status).toBe(409);
    await early.close();
    await send(v.token, 'now there is a conversation');
    const s = await openStream(v.token);
    expect(s.status).toBe(200);
    await s.close();
  });

  it('caps streams per visitor (503) and ends streams when the key is rotated', async () => {
    const fresh = await createUser(inst);
    const k = (await enable(fresh)).publicKey;
    const v = await session(k);
    await send(v.token, 'hello');
    const one = await openStream(v.token);
    const two = await openStream(v.token);
    const three = await openStream(v.token);
    expect([one.status, two.status, three.status]).toEqual([200, 200, 503]);
    await three.close();
    await request(inst.app)
      .post(`${settingsPath(fresh.workspaceId)}/key/rotate`)
      .set(bearer(fresh.accessToken));
    // Heartbeats (200 ms in this suite) re-check the session and end both streams.
    await eventually(() => Promise.resolve(inst.api.widget.streams.size === 0), 5_000);
    await one.close();
    await two.close();
  });
});

describe('review fixes (docs/reviews/phase-7.md)', () => {
  it('H1: anonymous messages never trigger AI triage; an agent opening the ticket does, once', async () => {
    const fresh = await createUser(inst);
    const k = (await enable(fresh)).publicKey;
    const before = triageCalls.length;
    const tickets: string[] = [];
    for (let i = 0; i < 4; i++) {
      const v = await session(k);
      for (let m = 0; m < 4; m++) {
        const sent = await send(v.token, `anonymous message ${String(m)}`);
        expect(sent.status).toBe(201);
        if (m === 0) tickets.push(sent.body.conversation.id);
      }
    }
    expect(triageCalls.length - before).toBe(0);
    const open = () =>
      request(inst.app)
        .get(`${API}/workspaces/${fresh.workspaceId}/tickets/${tickets[0] ?? ''}`)
        .set(bearer(fresh.accessToken));
    expect((await open()).status).toBe(200);
    await open();
    const released = triageCalls.slice(before);
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ ticketId: tickets[0], source: 'widget' });
  });

  it('H1: a verified visitor is triaged on the first message only, inside the widget slice', async () => {
    const ws = await createUser(inst);
    const k = (await enable(ws)).publicKey;
    const secret = (
      await request(inst.app)
        .post(`${settingsPath(ws.workspaceId)}/identity-secret/rotate`)
        .set(bearer(ws.accessToken))
    ).body.secret as string;
    await request(inst.app)
      .patch(settingsPath(ws.workspaceId))
      .set(bearer(ws.accessToken))
      .send({ identityMode: 'optional' });
    const email = 'verified@customer.example';
    const v = await session(k, { body: { identity: signedIdentity(secret, email, inst.clock) } });
    const before = triageCalls.length;
    for (let m = 0; m < 3; m++)
      expect((await send(v.token, `verified ${String(m)}`)).status).toBe(201);
    expect(triageCalls.length - before).toBe(1);
  });

  it('L1: expiring identity signatures are accepted only inside their window', async () => {
    const ws = await createUser(inst);
    const k = (await enable(ws)).publicKey;
    const secret = (
      await request(inst.app)
        .post(`${settingsPath(ws.workspaceId)}/identity-secret/rotate`)
        .set(bearer(ws.accessToken))
    ).body.secret as string;
    await request(inst.app)
      .patch(settingsPath(ws.workspaceId))
      .set(bearer(ws.accessToken))
      .send({ identityMode: 'required' });
    const email = 'exp@customer.example';
    const nowSec = Math.floor(inst.clock.now().getTime() / 1000);
    const sig = (e: number) =>
      createHmac('sha256', secret)
        .update(`${email}|${String(e)}`)
        .digest('hex');
    const start = (identity: Record<string, unknown>) =>
      request(inst.app)
        .post(w('/sessions'))
        .set('Origin', SHOP)
        .set('X-Forwarded-For', nextIp())
        .send({ key: k, identity });
    expect(
      (await start({ email, expires: nowSec + 3_600, signature: sig(nowSec + 3_600) })).status,
    ).toBe(201);
    // Five minutes of clock difference with the site's server are tolerated on both bounds.
    for (const e of [nowSec - 60, nowSec + 86_400 + 240]) {
      expect((await start({ email, expires: e, signature: sig(e) })).status).toBe(201);
    }
    for (const bad of [
      { email, expires: nowSec - 400, signature: sig(nowSec - 400) },
      { email, expires: nowSec + 86_400 + 400, signature: sig(nowSec + 86_400 + 400) },
      { email, expires: nowSec + 3 * 86_400, signature: sig(nowSec + 3 * 86_400) },
      // The plain signature does not cover an expiry the visitor added.
      {
        email,
        expires: nowSec + 3_600,
        signature: createHmac('sha256', secret).update(email).digest('hex'),
      },
    ]) {
      const res = await start(bad);
      expect(res.status).toBe(401);
      expect(res.body.error.reason).toBe('IDENTITY_INVALID');
    }
    // A signature without an expiry is refused with its own, explicit reason (P2 hardening).
    const plain = await start({
      email,
      signature: createHmac('sha256', secret).update(email).digest('hex'),
    });
    expect(plain.status).toBe(401);
    expect(plain.body.error.reason).toBe('IDENTITY_EXPIRY_REQUIRED');
    expect(plain.body.error.message).toMatch(/expires/);

    // In optional mode the same old-style signature identifies no one: an anonymous session,
    // so an embed keeps working while the site migrates (review L3).
    await request(inst.app)
      .patch(settingsPath(ws.workspaceId))
      .set(bearer(ws.accessToken))
      .send({ identityMode: 'optional' });
    const anonymous = await start({
      email,
      signature: createHmac('sha256', secret).update(email).digest('hex'),
    });
    expect(anonymous.status).toBe(201);
    expect(anonymous.body.identity?.email ?? null).toBeNull();
    // A signed identity with an expiry still verifies in optional mode; a forged one is refused.
    const signed = await start({ email, expires: nowSec + 3_600, signature: sig(nowSec + 3_600) });
    expect(signed.body.identity).toEqual({ email, verified: true });
    const forged = await start({ email, expires: nowSec + 3_600, signature: sig(nowSec + 60) });
    expect(forged.status).toBe(401);
    expect(forged.body.error.reason).toBe('IDENTITY_INVALID');
  });

  it('M3: repeated suggestion queries reuse one embedding (normalised query cache)', async () => {
    const v = await session();
    const before = embeddings.calls;
    for (const q of ['Where is my parcel?', 'where is my PARCEL', '  where   is my parcel!! ']) {
      const res = await request(inst.app)
        .get(w('/kb/suggest'))
        .query({ q })
        .set(asVisitor(v.token));
      expect(res.status).toBe(200);
    }
    expect(embeddings.calls - before).toBe(1);
  });

  describe('H2 and M2 with tight limits', () => {
    const tightEmbeddings = new ControlledEmbeddings(new HashEmbeddings());
    let tight: TicketingInstance;
    let ws: TestUser;
    let k = '';
    beforeAll(async () => {
      tight = startTicketingInstance(stores, {
        trustProxy: true,
        ticketing: { onCustomerMessage: () => undefined },
        widget: {
          limits: {
            sessionsPerIpHour: 3,
            sessionsPerNetworkHour: 6,
            conversationsPerWorkspaceDay: 5,
            anonymousShare: 0.6,
            conversationsPerIpHour: 100,
            conversationsPerNetworkHour: 100,
            conversationsPerPrefixDay: 100,
            slowModeAfterSessions: 1_000,
            suggestionEmbeddingsPerWorkspaceDay: 4,
          },
          streamLimits: { perWorkspace: 1, perAccount: 2, heartbeatMs: 60_000 },
        },
        kb: { embeddings: tightEmbeddings },
      });
      await tight.api.init();
      ws = await createUser(tight);
      const res = await request(tight.app)
        .patch(settingsPath(ws.workspaceId))
        .set(bearer(ws.accessToken))
        .send({ enabled: true, allowedOrigins: [SHOP] });
      k = res.body.publicKey;
    }, 120_000);
    afterAll(async () => {
      await tight.api.stop();
    });

    const start = (ip: string, body: Record<string, unknown> = {}) =>
      request(tight.app)
        .post(w('/sessions'))
        .set('Origin', SHOP)
        .set('X-Forwarded-For', ip)
        .send({ key: k, ...body });

    it('rotating addresses inside one IPv6 /64 (and one /48) shares the caps', async () => {
      const codes: number[] = [];
      for (let i = 1; i <= 5; i++)
        codes.push((await start(`2001:db8:aa:1::${i.toString(16)}`)).status);
      expect(codes).toEqual([201, 201, 201, 429, 429]);
      // Other /64s of the same /48 share the network cap (6 per hour).
      const more: number[] = [];
      for (let i = 2; i <= 6; i++)
        more.push((await start(`2001:db8:aa:${i.toString(16)}::1`)).status);
      expect(more.filter((c) => c === 201)).toHaveLength(3);
      // IPv4: a different address is a different client.
      expect((await start('203.0.113.7')).status).toBe(201);
    });

    it('anonymous traffic cannot take the whole daily capacity; verified visitors keep theirs', async () => {
      const anon = async (n: number) => {
        const s = await start(`192.0.2.${String(n)}`);
        return request(tight.app)
          .post(w('/messages'))
          .set({ Authorization: `Bearer ${String(s.body.token)}`, Origin: SHOP })
          .set('X-Forwarded-For', `192.0.2.${String(n)}`)
          .send({ text: 'spam' });
      };
      const codes: number[] = [];
      for (let n = 10; n < 15; n++) codes.push((await anon(n)).status);
      // 60 % of 5 conversations a day for anonymous visitors.
      expect(codes).toEqual([201, 201, 201, 429, 429]);
      const secret = (
        await request(tight.app)
          .post(`${settingsPath(ws.workspaceId)}/identity-secret/rotate`)
          .set(bearer(ws.accessToken))
      ).body.secret as string;
      await request(tight.app)
        .patch(settingsPath(ws.workspaceId))
        .set(bearer(ws.accessToken))
        .send({ identityMode: 'optional' });
      const email = 'real@customer.example';
      const v = await start('192.0.2.200', {
        identity: signedIdentity(secret, email, tight.clock),
      });
      const sent = await request(tight.app)
        .post(w('/messages'))
        .set({ Authorization: `Bearer ${String(v.body.token)}`, Origin: SHOP })
        .set('X-Forwarded-For', '192.0.2.200')
        .send({ text: 'I really need help' });
      expect(sent.status).toBe(201);
    });

    it('M2: one workspace gets only its fair share of the instance stream slots', async () => {
      const tightServer = tight.app.listen(0, '127.0.0.1');
      await new Promise((r) => tightServer.once('listening', r));
      const url = `http://127.0.0.1:${String((tightServer.address() as AddressInfo).port)}`;
      const workspaceKey = async () => {
        const u = await createUser(tight);
        const res = await request(tight.app)
          .patch(settingsPath(u.workspaceId))
          .set(bearer(u.accessToken))
          .send({ enabled: true, allowedOrigins: [SHOP] });
        return res.body.publicKey as string;
      };
      const open = async (pk: string, ip: string) => {
        const s = await request(tight.app)
          .post(w('/sessions'))
          .set('Origin', SHOP)
          .set('X-Forwarded-For', ip)
          .send({ key: pk });
        const token = String(s.body.token);
        const sent = await request(tight.app)
          .post(w('/messages'))
          .set({ Authorization: `Bearer ${token}`, Origin: SHOP })
          .set('X-Forwarded-For', ip)
          .send({ text: 'hi' });
        expect(sent.status).toBe(201);
        const controller = new AbortController();
        const res = await fetch(`${url}${w('/stream')}`, {
          headers: { Authorization: `Bearer ${token}`, Origin: SHOP },
          signal: controller.signal,
        });
        return {
          status: res.status,
          close: () => {
            controller.abort();
          },
        };
      };
      const busy = await workspaceKey();
      const quiet = await workspaceKey();
      const a = await open(busy, '198.18.0.1');
      const b = await open(busy, '198.18.0.2');
      const c = await open(quiet, '198.18.0.3');
      expect([a.status, b.status, c.status]).toEqual([200, 503, 200]);
      for (const x of [a, b, c]) x.close();
      await new Promise((r) => tightServer.close(r));
    });

    it('FC7-M3: one owner account cannot take the stream slots of other tenants', async () => {
      const tightServer = tight.app.listen(0, '127.0.0.1');
      await new Promise((r) => tightServer.once('listening', r));
      const url = `http://127.0.0.1:${String((tightServer.address() as AddressInfo).port)}`;
      const owner2 = await createUser(tight);
      const keys: string[] = [];
      for (let i = 0; i < 3; i++) {
        let wsId = owner2.workspaceId;
        if (i > 0) {
          const created = await request(tight.app)
            .post(`${API}/workspaces`)
            .set(bearer(owner2.accessToken))
            .send({ name: `Account workspace ${String(i)}` });
          wsId = (created.body as { workspace: { id: string } }).workspace.id;
        }
        const res = await request(tight.app)
          .patch(settingsPath(wsId))
          .set(bearer(owner2.accessToken))
          .send({ enabled: true, allowedOrigins: [SHOP] });
        keys.push(res.body.publicKey as string);
      }
      const other = await createUser(tight);
      keys.push(
        (
          await request(tight.app)
            .patch(settingsPath(other.workspaceId))
            .set(bearer(other.accessToken))
            .send({ enabled: true, allowedOrigins: [SHOP] })
        ).body.publicKey as string,
      );
      const statuses: number[] = [];
      const closers: (() => void)[] = [];
      for (const [i, pk] of keys.entries()) {
        const ip = `198.19.${String(i)}.1`;
        const s = await request(tight.app)
          .post(w('/sessions'))
          .set('Origin', SHOP)
          .set('X-Forwarded-For', ip)
          .send({ key: pk });
        const token = String(s.body.token);
        await request(tight.app)
          .post(w('/messages'))
          .set({ Authorization: `Bearer ${token}`, Origin: SHOP })
          .set('X-Forwarded-For', ip)
          .send({ text: 'hi' });
        const controller = new AbortController();
        const res = await fetch(`${url}${w('/stream')}`, {
          headers: { Authorization: `Bearer ${token}`, Origin: SHOP },
          signal: controller.signal,
        });
        statuses.push(res.status);
        closers.push(() => {
          controller.abort();
        });
      }
      // Account cap 2: the owner's third workspace is refused; another account still gets one.
      expect(statuses).toEqual([200, 200, 503, 200]);
      for (const c of closers) c();
      await new Promise((r) => tightServer.close(r));
    });

    it('FC7-L1: anonymous visitors use only their share of the suggestion budget', async () => {
      const u = await createUser(tight);
      const pk = (
        await request(tight.app)
          .patch(settingsPath(u.workspaceId))
          .set(bearer(u.accessToken))
          .send({ enabled: true, allowedOrigins: [SHOP] })
      ).body.publicKey as string;
      const visitor = async (ip: string) =>
        String(
          (
            await request(tight.app)
              .post(w('/sessions'))
              .set('Origin', SHOP)
              .set('X-Forwarded-For', ip)
              .send({ key: pk })
          ).body.token,
        );
      const ask = (token: string, ip: string, q: string) =>
        request(tight.app)
          .get(w('/kb/suggest'))
          .query({ q })
          .set({ Authorization: `Bearer ${token}`, Origin: SHOP })
          .set('X-Forwarded-For', ip);
      const anon = await visitor('192.0.2.50');
      const before = tightEmbeddings.calls;
      for (const q of ['first question', 'second question', 'third question']) {
        expect((await ask(anon, '192.0.2.50', q)).status).toBe(200);
      }
      // 60 % of 4 per day for anonymous first-time visitors: the third query is not embedded.
      expect(tightEmbeddings.calls - before).toBe(2);
      // A returning visitor (with a conversation) still gets suggestions from the reserved part.
      const returning = await visitor('192.0.2.51');
      await request(tight.app)
        .post(w('/messages'))
        .set({ Authorization: `Bearer ${returning}`, Origin: SHOP })
        .set('X-Forwarded-For', '192.0.2.51')
        .send({ text: 'hello' });
      expect((await ask(returning, '192.0.2.51', 'fourth question')).status).toBe(200);
      expect(tightEmbeddings.calls - before).toBe(3);
    });
  });
});

describe('FC7-M2: slow mode shares slots fairly by network', () => {
  let slow: TicketingInstance;
  let u: TestUser;
  let pk = '';
  beforeAll(async () => {
    slow = startTicketingInstance(stores, {
      trustProxy: true,
      ticketing: { onCustomerMessage: () => undefined },
      widget: {
        limits: {
          slowModeAfterSessions: 3,
          slowModeSessionsPerNetworkMinute: 1,
          slowModeSessionsPerIpHour: 5,
        },
      },
    });
    await slow.api.init();
    u = await createUser(slow);
    pk = (
      await request(slow.app)
        .patch(settingsPath(u.workspaceId))
        .set(bearer(u.accessToken))
        .send({ enabled: true, allowedOrigins: [SHOP] })
    ).body.publicKey as string;
  }, 120_000);
  afterAll(async () => {
    await slow.api.stop();
  });

  const start = (ip: string, body: Record<string, unknown> = {}) =>
    request(slow.app)
      .post(w('/sessions'))
      .set('Origin', SHOP)
      .set('X-Forwarded-For', ip)
      .send({ key: pk, ...body });

  it('an attacker network cannot take the slots of other networks; returning visitors pass; the owner is told', async () => {
    // The burst: 3 anonymous sessions switch slow mode on.
    for (const ip of ['10.1.0.1', '10.2.0.1', '10.3.0.1'])
      expect((await start(ip)).status).toBe(201);
    // One network gets 1 slot a minute in slow mode, whatever it rotates.
    const first = await start('198.51.100.10');
    expect(first.status).toBe(201);
    expect((await start('198.51.100.11')).status).toBe(429);
    expect((await start('198.51.100.12')).status).toBe(429);
    // A visitor from another network still gets in.
    expect((await start('203.0.113.5')).status).toBe(201);
    // A returning visitor of the attacked network keeps priority with its previous token.
    expect((await start('198.51.100.13', { previousToken: first.body.token })).status).toBe(201);
    // A forged or foreign previous token gives no priority.
    expect(
      (await start('198.51.100.14', { previousToken: `${String(first.body.token)}x` })).status,
    ).toBe(429);
    // The owner gets one slow-mode notice.
    await slow.api.background.drain();
    await eventually(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return readOutbox(slow.outbox).some((m) => m.to === u.email && /slow mode/i.test(m.subject));
    }, 5_000);
    expect(readOutbox(slow.outbox).filter((m) => /slow mode/i.test(m.subject))).toHaveLength(1);
  });
});

describe('widget quota refunds (re-review 3)', () => {
  // Reservations take a while and the conversation cap refuses: the message units already taken
  // must go back to the window they were taken in, not the one the refund runs in.
  const reserved = new Map<string, number | undefined>();
  const refunds: { key: string; now: number | undefined; at: number }[] = [];
  class Recording extends MemoryQuotaStore {
    override async reserve(key: string, windowMs: number, limit: number, now?: number) {
      reserved.set(key, now);
      await new Promise((r) => setTimeout(r, 15));
      if (key.startsWith('wconv:ws:')) return false;
      return super.reserve(key, windowMs, limit, now);
    }
    override async refund(key: string, windowMs: number, now?: number) {
      refunds.push({ key, now, at: Date.now() });
      return super.refund(key, windowMs, now);
    }
  }
  let rec: TicketingInstance;
  let u: TestUser;
  let pk = '';
  beforeAll(async () => {
    rec = startTicketingInstance(stores, {
      trustProxy: true,
      quotas: new Recording(),
      ticketing: { onCustomerMessage: () => undefined },
    });
    await rec.api.init();
    u = await createUser(rec);
    pk = (
      await request(rec.app)
        .patch(settingsPath(u.workspaceId))
        .set(bearer(u.accessToken))
        .send({ enabled: true, allowedOrigins: [SHOP] })
    ).body.publicKey as string;
  }, 120_000);
  afterAll(async () => {
    await rec.api.stop();
  });

  it('give the units back with their reservation time', async () => {
    const started = await request(rec.app)
      .post(w('/sessions'))
      .set('Origin', SHOP)
      .set('X-Forwarded-For', '192.0.2.44')
      .send({ key: pk });
    expect(started.status).toBe(201);
    const res = await request(rec.app)
      .post(w('/messages'))
      .set(asVisitor(started.body.token))
      .set('X-Forwarded-For', '192.0.2.44')
      .send({ text: 'hello' });
    expect(res.status).toBe(429);
    const given = refunds.filter((r) => r.key.startsWith('wmsg:'));
    expect(given.length).toBeGreaterThan(0);
    for (const r of given) {
      expect(r.now).toBeDefined();
      expect(r.now).toBe(reserved.get(r.key));
      expect(r.at).toBeGreaterThan(r.now ?? Infinity);
    }
  });
});
