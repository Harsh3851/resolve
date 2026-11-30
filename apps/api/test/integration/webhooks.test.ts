/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  webhookDeliveryResponseSchema,
  webhookEndpointListResponseSchema,
  webhookEndpointWithSecretResponseSchema,
  webhookPayloadSchema,
} from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SafeHttpClient, type ResolvedAddress } from '../../src/infra/http/safe-http-client.js';
import { integrationsModels } from '../../src/infra/mongo/models/integrations.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import { retryDelayMs } from '../../src/modules/webhooks/service.js';
import { verifyWebhook } from '../../src/modules/webhooks/signing.js';
import {
  addMember,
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
import {
  createTicket,
  startTicketingInstance,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/**
 * Phase 6 outbound webhooks (ADR-0013): signing and the reference verifier, retries with equal
 * jitter, DLQ, 410 and sustained-failure auto-disable, SSRF refusals (one per blocked range),
 * slow-endpoint isolation, rotation overlap, test ping, redelivery and cross-tenant isolation.
 */

interface Received {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
  at: number;
}

interface Behaviour {
  status: number;
  delayMs?: number;
  headers?: Record<string, string>;
  body?: string;
}

let stores: Stores;
let inst: TicketingInstance;
let receiver: Server;
let base = '';
const received: Received[] = [];
const behaviour = new Map<string, Behaviour>();
const inFlight = new Map<string, number>();
const maxInFlight = new Map<string, number>();

const BLOCKED: readonly [string, string][] = [
  ['0.0.0.0/8', '0.1.2.3'],
  ['10.0.0.0/8', '10.20.30.40'],
  ['100.64.0.0/10 (CGNAT)', '100.100.1.1'],
  ['127.0.0.0/8', '127.0.0.9'],
  ['169.254.0.0/16 (metadata)', '169.254.169.254'],
  ['172.16.0.0/12', '172.31.255.1'],
  ['192.0.0.0/24', '192.0.0.8'],
  ['192.0.2.0/24', '192.0.2.10'],
  ['192.88.99.0/24', '192.88.99.1'],
  ['192.168.0.0/16', '192.168.1.1'],
  ['198.18.0.0/15', '198.19.0.1'],
  ['198.51.100.0/24', '198.51.100.7'],
  ['203.0.113.0/24', '203.0.113.9'],
  ['224.0.0.0/4 (multicast)', '239.255.255.250'],
  ['240.0.0.0/4 (reserved)', '255.255.255.255'],
  [':: (unspecified)', '::'],
  ['::1 (loopback)', '::1'],
  ['::/96 (IPv4-compatible)', '::7f00:1'],
  ['::ffff:0:0/96 (IPv4-mapped)', '::ffff:127.0.0.1'],
  ['64:ff9b::/96 (NAT64)', '64:ff9b::a00:1'],
  ['64:ff9b:1::/48', '64:ff9b:1::1'],
  ['100::/64 (discard)', '100::1'],
  ['2001::/23 (Teredo etc.)', '2001:0:4136:e378::1'],
  ['2001:db8::/32 (documentation)', '2001:db8::1'],
  ['2002::/16 (6to4)', '2002:a00:1::1'],
  ['fc00::/7 (ULA)', 'fd12:3456::1'],
  ['fe80::/10 (link-local)', 'fe80::1'],
  ['fec0::/10 (site-local)', 'fec0::1'],
  ['ff00::/8 (multicast)', 'ff02::1'],
];

/** Test DNS: `rN.blocked.test` resolves to the N-th blocked address; anything else to loopback. */
const resolver = (hostname: string): Promise<ResolvedAddress[]> => {
  const m = /^r(\d+)\.blocked\.test$/.exec(hostname);
  if (m) {
    const ip = BLOCKED[Number(m[1])]?.[1] ?? '10.0.0.1';
    return Promise.resolve([{ address: ip, family: ip.includes(':') ? 6 : 4 }]);
  }
  return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
};

beforeAll(async () => {
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '/';
      received.push({
        path,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        at: Date.now(),
      });
      const n = (inFlight.get(path) ?? 0) + 1;
      inFlight.set(path, n);
      maxInFlight.set(path, Math.max(maxInFlight.get(path) ?? 0, n));
      const b = behaviour.get(path) ?? { status: 200 };
      setTimeout(() => {
        inFlight.set(path, (inFlight.get(path) ?? 1) - 1);
        if (res.destroyed) return;
        res.writeHead(b.status, { 'content-type': 'text/plain', ...b.headers });
        res.end(b.body ?? 'ok');
      }, b.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}`;
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    integrations: {
      http: new SafeHttpClient({
        allowHttp: true,
        resolver,
        testOnlyAllowedAddresses: ['127.0.0.1'],
      }),
      random: () => 0.5,
      webhookLimits: { timeoutMs: 1_500 },
    },
  });
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
  await new Promise<void>((r) =>
    receiver.close(() => {
      r();
    }),
  );
});

beforeEach(async () => {
  await resetDatabase(stores.db);
  received.length = 0;
  behaviour.clear();
});

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WEBHOOK_JOBS = ['webhook.fanout', 'webhook.deliver'];

/** Runs webhook jobs until none is due; with `follow`, moves the clock to each retry. */
async function settle(t: TicketingInstance = inst, follow = false, maxSteps = 100): Promise<void> {
  const { queue, runner } = t.api.ticketing;
  for (let step = 0; step < maxSteps; step++) {
    const started = Date.now();
    for (;;) {
      await runner.idle();
      const busy = await runAsSystem('test: webhook jobs', () =>
        queue.model.countDocuments({
          type: op({ $in: WEBHOOK_JOBS }),
          $or: [{ status: 'queued', runAt: op({ $lte: t.clock.now() }) }, { status: 'running' }],
        }),
      );
      if (busy === 0) break;
      if (Date.now() - started > 20_000) throw new Error('webhook jobs did not settle');
      await sleep(20);
    }
    if (!follow) return;
    const next = await runAsSystem('test: next webhook job', () =>
      queue.model
        .findOne({ type: op({ $in: WEBHOOK_JOBS }), status: 'queued' })
        .sort({ runAt: 1 })
        .lean(),
    );
    if (!next) return;
    t.clock.set(Math.max(t.clock.now().getTime(), next.runAt.getTime()));
  }
}

async function createEndpoint(
  owner: TestUser,
  path: string,
  events: string[] = ['ticket.created'],
  t: TicketingInstance = inst,
) {
  const res = await request(t.app)
    .post(`${ws(owner)}/webhooks`)
    .set(bearer(owner.accessToken))
    .send({ url: `${base}${path}`, events, description: 'CRM' });
  expect(res.status, res.text).toBe(201);
  return webhookEndpointWithSecretResponseSchema.parse(res.body);
}

async function deliveriesOf(owner: TestUser, endpointId: string, t: TicketingInstance = inst) {
  const res = await request(t.app)
    .get(`${ws(owner)}/webhooks/${endpointId}/deliveries`)
    .set(bearer(owner.accessToken));
  expect(res.status).toBe(200);
  return res.body.deliveries as {
    id: string;
    status: string;
    attempts: number;
    eventId: string;
    eventType: string;
    lastStatusCode: number | null;
    nextAttemptAt: string | null;
  }[];
}

const hits = (path: string) => received.filter((r) => r.path === path);

describe('endpoint management', () => {
  it('admins manage endpoints, the secret is shown once, agents and viewers cannot (RBAC)', async () => {
    const owner = await createUser(inst);
    const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const created = await createEndpoint(admin, '/rbac');
    expect(created.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const list = await request(inst.app)
      .get(`${ws(owner)}/webhooks`)
      .set(bearer(owner.accessToken));
    expect(JSON.stringify(list.body)).not.toContain(created.secret);
    expect(webhookEndpointListResponseSchema.parse(list.body).endpoints).toHaveLength(1);
    for (const [method, path] of [
      ['get', '/webhooks'],
      ['post', '/webhooks'],
      ['patch', `/webhooks/${created.endpoint.id}`],
      ['delete', `/webhooks/${created.endpoint.id}`],
      ['post', `/webhooks/${created.endpoint.id}/rotate`],
      ['get', `/webhooks/${created.endpoint.id}/deliveries`],
    ] as const) {
      const res = await request(inst.app)
        [method](`${ws(owner)}${path}`)
        .set(bearer(agent.accessToken))
        .send({ url: `${base}/x`, events: ['ticket.created'] });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    const outsider = await createUser(inst);
    const foreign = await request(inst.app)
      .get(`${ws(owner)}/webhooks/${created.endpoint.id}/deliveries`)
      .set(bearer(outsider.accessToken));
    expect(foreign.status).toBe(404);
    const theirs = await request(inst.app)
      .get(`${ws(outsider)}/webhooks/${created.endpoint.id}/deliveries`)
      .set(bearer(outsider.accessToken));
    expect(theirs.status).toBe(404);
  });

  it.each(BLOCKED.map(([range], i) => [range, i] as const))(
    'refuses an endpoint whose host resolves into %s (SSRF)',
    async (_range, i) => {
      const owner = await createUser(inst);
      const res = await request(inst.app)
        .post(`${ws(owner)}/webhooks`)
        .set(bearer(owner.accessToken))
        .send({ url: `https://r${String(i)}.blocked.test/hook`, events: ['ticket.created'] });
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].path).toBe('body.url');
    },
  );

  it('refuses literal private addresses, credentials in the URL and plain http in production', async () => {
    const owner = await createUser(inst);
    for (const url of [
      'https://10.0.0.5/hook',
      'https://[::1]/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pw@hooks.example.com/x',
      'ftp://hooks.example.com/x',
    ]) {
      const res = await request(inst.app)
        .post(`${ws(owner)}/webhooks`)
        .set(bearer(owner.accessToken))
        .send({ url, events: ['ticket.created'] });
      expect(res.status, url).toBe(400);
    }
    const prod = startTicketingInstance(stores, {
      integrations: { http: new SafeHttpClient({ allowHttp: false, resolver }) },
    });
    try {
      const res = await request(prod.app)
        .post(`${ws(owner)}/webhooks`)
        .set(bearer(owner.accessToken))
        .send({ url: 'http://hooks.example.com/x', events: ['ticket.created'] });
      expect(res.status).toBe(400);
    } finally {
      await prod.api.stop();
    }
  });
});

describe('signed delivery', () => {
  it('delivers a signed event the reference verifier accepts; tampering and stale timestamps fail', async () => {
    const owner = await createUser(inst);
    const ep = await createEndpoint(owner, '/signed', ['ticket.created']);
    const t = await createTicket(inst, owner);
    await settle();
    const [hit] = hits('/signed');
    if (!hit) throw new Error('no delivery');
    const payload = webhookPayloadSchema.parse(JSON.parse(hit.body));
    expect(payload).toMatchObject({ type: 'ticket.created', workspaceId: owner.workspaceId });
    expect((payload.data['ticket'] as { id: string }).id).toBe(t.id);
    expect(hit.headers['x-resolve-event-id']).toBe(payload.id);
    expect(hit.headers['x-resolve-event-type']).toBe('ticket.created');
    expect(hit.headers['x-resolve-delivery-attempt']).toBe('1');
    expect(hit.headers['content-type']).toBe('application/json');
    const sig = hit.headers['x-resolve-signature'] as string;
    expect(sig).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);
    const now = Math.floor(Date.now() / 1000);
    expect(verifyWebhook(ep.secret, sig, hit.body, now)).toBe('ok');
    expect(verifyWebhook(ep.secret, sig, hit.body.replace('ticket', 'tickeT'), now)).toBe(
      'mismatch',
    );
    expect(verifyWebhook('whsec_wrong', sig, hit.body, now)).toBe('mismatch');
    // Replay protection: a captured request is refused once it is older than 5 minutes.
    expect(verifyWebhook(ep.secret, sig, hit.body, now + 301)).toBe('stale');
    expect(verifyWebhook(ep.secret, undefined, hit.body, now)).toBe('malformed');
    // Unsubscribed events (ticket.updated) are not sent; only one delivery exists.
    await request(inst.app)
      .patch(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken))
      .send({ priority: 'high' });
    await settle();
    expect(hits('/signed')).toHaveLength(1);
    const [d] = await deliveriesOf(owner, ep.endpoint.id);
    expect(d).toMatchObject({ status: 'succeeded', attempts: 1, lastStatusCode: 200 });
    // The log shows the request without the signature.
    const detail = webhookDeliveryResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/webhooks/${ep.endpoint.id}/deliveries/${d?.id ?? ''}`)
          .set(bearer(owner.accessToken))
      ).body,
    ).delivery;
    expect(detail.request.headers['x-resolve-signature']).toContain('<redacted>');
    expect(JSON.stringify(detail)).not.toContain(ep.secret);
    expect(detail.log[0]).toMatchObject({ statusCode: 200, responseSnippet: 'ok' });
  });

  it('derives resolved, replied and received events, and redelivery keeps the event id', async () => {
    const owner = await createUser(inst);
    const ep = await createEndpoint(owner, '/derived', [
      'ticket.resolved',
      'ticket.replied',
      'message.received',
    ]);
    const t = await createTicket(inst, owner);
    await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'Done.', status: 'resolved' });
    await settle();
    const types = hits('/derived').map((h) => h.headers['x-resolve-event-type']);
    expect(types.sort()).toEqual(['message.received', 'ticket.replied', 'ticket.resolved']);
    const resolved = (await deliveriesOf(owner, ep.endpoint.id)).find(
      (d) => d.eventType === 'ticket.resolved',
    );
    if (!resolved) throw new Error('fixture');
    const again = await request(inst.app)
      .post(`${ws(owner)}/webhooks/${ep.endpoint.id}/deliveries/${resolved.id}/redeliver`)
      .set(bearer(owner.accessToken));
    expect(again.status).toBe(200);
    await settle();
    const resolvedHits = hits('/derived').filter(
      (h) => h.headers['x-resolve-event-type'] === 'ticket.resolved',
    );
    expect(resolvedHits).toHaveLength(2);
    expect(resolvedHits[1]?.headers['x-resolve-event-id']).toBe(
      resolvedHits[0]?.headers['x-resolve-event-id'],
    );
    expect(resolvedHits[1]?.headers['x-resolve-delivery-attempt']).toBe('2');
  });

  it('a rotation signs with both secrets for the overlap, then only the new one', async () => {
    const owner = await createUser(inst);
    const ep = await createEndpoint(owner, '/rotate');
    const rotated = webhookEndpointWithSecretResponseSchema.parse(
      (
        await request(inst.app)
          .post(`${ws(owner)}/webhooks/${ep.endpoint.id}/rotate`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(rotated.secret).not.toBe(ep.secret);
    expect(rotated.endpoint.previousSecretExpiresAt).not.toBeNull();
    await createTicket(inst, owner);
    await settle();
    const first = hits('/rotate')[0];
    if (!first) throw new Error('fixture');
    const sig = first.headers['x-resolve-signature'] as string;
    expect(sig.match(/v1=/g)).toHaveLength(2);
    const now = Math.floor(Date.now() / 1000);
    expect(verifyWebhook(ep.secret, sig, first.body, now)).toBe('ok');
    expect(verifyWebhook(rotated.secret, sig, first.body, now)).toBe('ok');
    inst.clock.set(inst.clock.now().getTime() + 25 * 3_600_000);
    await createTicket(inst, owner, { subject: 'After overlap' });
    await settle();
    const second = hits('/rotate')[1];
    if (!second) throw new Error('fixture');
    const sig2 = second.headers['x-resolve-signature'] as string;
    expect(sig2.match(/v1=/g)).toHaveLength(1);
    expect(verifyWebhook(ep.secret, sig2, second.body, now)).toBe('mismatch');
    expect(verifyWebhook(rotated.secret, sig2, second.body, now)).toBe('ok');
  });

  it('test ping sends one signed webhook.ping and reports the outcome', async () => {
    const owner = await createUser(inst);
    const ep = await createEndpoint(owner, '/ping');
    const ok = await request(inst.app)
      .post(`${ws(owner)}/webhooks/${ep.endpoint.id}/test`)
      .set(bearer(owner.accessToken));
    expect(ok.status).toBe(200);
    expect(ok.body.delivery).toMatchObject({ eventType: 'webhook.ping', status: 'succeeded' });
    const hit = hits('/ping')[0];
    expect(
      verifyWebhook(
        ep.secret,
        hit?.headers['x-resolve-signature'] as string,
        hit?.body ?? '',
        Math.floor(Date.now() / 1000),
      ),
    ).toBe('ok');
    behaviour.set('/ping', { status: 503 });
    const bad = await request(inst.app)
      .post(`${ws(owner)}/webhooks/${ep.endpoint.id}/test`)
      .set(bearer(owner.accessToken));
    expect(bad.body.delivery).toMatchObject({ status: 'failed', lastStatusCode: 503 });
  });
});

describe('retries, dead letters and auto-disable', () => {
  it('retries a 500 with equal jitter for 14 attempts (16-32 h), then dead-letters it', async () => {
    const owner = await createUser(inst);
    const ep = await createEndpoint(owner, '/flaky');
    behaviour.set('/flaky', { status: 500, body: 'x'.repeat(2_000) });
    const startedAt = inst.clock.now().getTime();
    await createTicket(inst, owner);
    await settle();
    const [pending] = await deliveriesOf(owner, ep.endpoint.id);
    expect(pending).toMatchObject({ status: 'pending', attempts: 1, lastStatusCode: 500 });
    // First retry: cap = min(6 h, 30 s * 2^1) = 60 s; equal jitter puts it in [30 s, 60 s].
    const delay = Date.parse(pending?.nextAttemptAt ?? '') - inst.clock.now().getTime();
    expect(delay).toBeGreaterThanOrEqual(30_000);
    expect(delay).toBeLessThanOrEqual(60_000);
    await settle(inst, true);
    const [dead] = await deliveriesOf(owner, ep.endpoint.id);
    expect(dead).toMatchObject({ status: 'dead', attempts: 14 });
    expect(hits('/flaky')).toHaveLength(14);
    const window = inst.clock.now().getTime() - startedAt;
    expect(window).toBeGreaterThanOrEqual(16 * 3_600_000);
    expect(window).toBeLessThanOrEqual(32.6 * 3_600_000);
    // The documented bounds: sum of the minimum and maximum delays over 13 gaps.
    const lo = Array.from({ length: 13 }, (_, i) =>
      retryDelayMs(i + 1, { backoffBaseMs: 30_000, backoffCapMs: 21_600_000 }, () => 0),
    );
    const hi = Array.from({ length: 13 }, (_, i) =>
      retryDelayMs(i + 1, { backoffBaseMs: 30_000, backoffCapMs: 21_600_000 }, () => 1),
    );
    expect(lo.reduce((a, b) => a + b, 0) / 3_600_000).toBeGreaterThan(16);
    expect(hi.reduce((a, b) => a + b, 0) / 3_600_000).toBeLessThan(32.6);
    const detail = webhookDeliveryResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/webhooks/${ep.endpoint.id}/deliveries/${dead?.id ?? ''}`)
          .set(bearer(owner.accessToken))
      ).body,
    ).delivery;
    expect(detail.log).toHaveLength(14);
    expect(detail.log[0]?.responseSnippet?.length).toBeLessThanOrEqual(512);
    const endpoint = (
      await request(inst.app)
        .get(`${ws(owner)}/webhooks`)
        .set(bearer(owner.accessToken))
    ).body.endpoints[0];
    expect(endpoint).toMatchObject({ enabled: true, consecutiveFailures: 1 });
  });

  it('does not retry other 4xx; honours Retry-After on 429', async () => {
    const owner = await createUser(inst);
    const ep400 = await createEndpoint(owner, '/bad-request');
    behaviour.set('/bad-request', { status: 400 });
    const ep429 = await createEndpoint(owner, '/slow-down');
    behaviour.set('/slow-down', { status: 429, headers: { 'retry-after': '7200' } });
    await createTicket(inst, owner);
    await settle();
    expect((await deliveriesOf(owner, ep400.endpoint.id))[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastStatusCode: 400,
    });
    const throttled = (await deliveriesOf(owner, ep429.endpoint.id))[0];
    expect(throttled?.status).toBe('pending');
    expect(
      Date.parse(throttled?.nextAttemptAt ?? '') - inst.clock.now().getTime(),
    ).toBeGreaterThanOrEqual(7_200_000);
  });

  it('410 disables the endpoint at once, audits it and emails the owners', async () => {
    const owner = await createUser(inst);
    const ep = await createEndpoint(owner, '/gone');
    behaviour.set('/gone', { status: 410 });
    await createTicket(inst, owner);
    await settle();
    const endpoint = (
      await request(inst.app)
        .get(`${ws(owner)}/webhooks`)
        .set(bearer(owner.accessToken))
    ).body.endpoints[0];
    expect(endpoint).toMatchObject({ enabled: false, disabledReason: 'gone' });
    await inst.api.background.drain();
    expect(
      readOutbox(inst.outbox).some(
        (m) => m.to === owner.email && m.subject === 'A webhook endpoint was disabled',
      ),
    ).toBe(true);
    // Disabled endpoints get nothing; re-enabling resets the state.
    await createTicket(inst, owner, { subject: 'While disabled' });
    await settle();
    expect(hits('/gone')).toHaveLength(1);
    const reenabled = await request(inst.app)
      .patch(`${ws(owner)}/webhooks/${ep.endpoint.id}`)
      .set(bearer(owner.accessToken))
      .send({ enabled: true });
    expect(reenabled.body).toMatchObject({
      enabled: true,
      disabledReason: null,
      consecutiveFailures: 0,
    });
    const audit = await request(inst.app)
      .get(`${ws(owner)}/audit-logs?limit=100`)
      .set(bearer(owner.accessToken));
    expect(JSON.stringify(audit.body)).toContain('webhook.disabled');
  });

  it('consecutive dead deliveries disable the endpoint (threshold), a success resets the count', async () => {
    const local = startTicketingInstance(stores, {
      integrations: {
        http: new SafeHttpClient({
          allowHttp: true,
          resolver,
          testOnlyAllowedAddresses: ['127.0.0.1'],
        }),
        random: () => 0.5,
        webhookLimits: { maxAttempts: 2, disableAfterDead: 3, timeoutMs: 1_500 },
      },
    });
    try {
      const owner = await createUser(inst);
      const ep = await createEndpoint(owner, '/dying', ['ticket.created'], local);
      behaviour.set('/dying', { status: 502 });
      for (let i = 0; i < 2; i++) await createTicket(local, owner, { subject: `T${String(i)}` });
      await settle(local, true);
      let state = (
        await request(local.app)
          .get(`${ws(owner)}/webhooks`)
          .set(bearer(owner.accessToken))
      ).body.endpoints[0];
      expect(state).toMatchObject({ enabled: true, consecutiveFailures: 2 });
      behaviour.set('/dying', { status: 200 });
      await createTicket(local, owner, { subject: 'ok' });
      await settle(local, true);
      state = (
        await request(local.app)
          .get(`${ws(owner)}/webhooks`)
          .set(bearer(owner.accessToken))
      ).body.endpoints[0];
      expect(state.consecutiveFailures).toBe(0);
      behaviour.set('/dying', { status: 502 });
      for (let i = 0; i < 3; i++) await createTicket(local, owner, { subject: `D${String(i)}` });
      await settle(local, true);
      state = (
        await request(local.app)
          .get(`${ws(owner)}/webhooks`)
          .set(bearer(owner.accessToken))
      ).body.endpoints[0];
      expect(state).toMatchObject({ enabled: false, disabledReason: 'failing' });
      expect(ep.endpoint.id).toBe(state.id);
    } finally {
      await local.api.stop();
    }
  });
});

describe('isolation', () => {
  it('a slow endpoint holds at most two sends; a fast endpoint in the same workspace is not delayed', async () => {
    const owner = await createUser(inst);
    await createEndpoint(owner, '/slow');
    await createEndpoint(owner, '/fast');
    behaviour.set('/slow', { status: 200, delayMs: 1_200 });
    const started = Date.now();
    for (let i = 0; i < 6; i++) await createTicket(inst, owner, { subject: `S${String(i)}` });
    // The fast endpoint has all six well before the slow one could have answered six in a row.
    for (let i = 0; i < 200 && hits('/fast').length < 6; i++) await sleep(25);
    expect(hits('/fast')).toHaveLength(6);
    expect(Date.now() - started).toBeLessThan(6 * 1_200);
    await settle(inst, true);
    expect(hits('/slow')).toHaveLength(6);
    expect(maxInFlight.get('/slow') ?? 0).toBeLessThanOrEqual(2);
  });

  it("one workspace's events never reach another workspace's endpoints (XT)", async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const epB = await createEndpoint(b, '/tenant-b');
    await createTicket(inst, a, { subject: 'A only' });
    await settle();
    expect(hits('/tenant-b')).toHaveLength(0);
    // A's member cannot read B's log, even by id.
    await createTicket(inst, b);
    await settle();
    const [d] = await deliveriesOf(b, epB.endpoint.id);
    const res = await request(inst.app)
      .get(`${ws(b)}/webhooks/${epB.endpoint.id}/deliveries/${d?.id ?? ''}`)
      .set(bearer(a.accessToken));
    expect(res.status).toBe(404);
    const viaOwn = await request(inst.app)
      .get(`${ws(a)}/webhooks/${epB.endpoint.id}/deliveries/${d?.id ?? ''}`)
      .set(bearer(a.accessToken));
    expect(viaOwn.status).toBe(404);
    const count = await runAsSystem('test: deliveries', () =>
      integrationsModels(stores.mongo.connection).deliveries.countDocuments({
        workspaceId: a.workspaceId,
      }),
    );
    expect(count).toBe(0);
  });
});

describe('queue hygiene under a slow endpoint (Phase 6 review H1)', () => {
  it('a busy endpoint reschedules the same job instead of minting new ones', async () => {
    const local = startTicketingInstance(stores, {
      integrations: {
        http: new SafeHttpClient({
          allowHttp: true,
          resolver,
          testOnlyAllowedAddresses: ['127.0.0.1'],
        }),
        random: () => 0.5,
        webhookLimits: { timeoutMs: 1_500, perEndpointConcurrency: 1 },
      },
    });
    try {
      const owner = await createUser(inst);
      await createEndpoint(owner, '/tarpit', ['ticket.created'], local);
      behaviour.set('/tarpit', { status: 200, delayMs: 600 });
      for (let i = 0; i < 6; i++)
        await createTicket(local, owner, { subject: `Tarpit ${String(i)}` });
      await settle(local, true, 400);
      expect(hits('/tarpit')).toHaveLength(6);
      const jobs = await runAsSystem('test: jobs', () =>
        local.api.ticketing.queue.model.countDocuments({
          workspaceId: owner.workspaceId,
          type: 'webhook.deliver',
        }),
      );
      // One job per delivery: deferrals while the endpoint was busy reused the same document.
      expect(jobs).toBe(6);
    } finally {
      await local.api.stop();
    }
  });

  it('caps the pending backlog per endpoint: overflow is dead-lettered and the endpoint disabled', async () => {
    const local = startTicketingInstance(stores, {
      ticketing: { runJobs: false },
      integrations: {
        http: new SafeHttpClient({
          allowHttp: true,
          resolver,
          testOnlyAllowedAddresses: ['127.0.0.1'],
        }),
        webhookLimits: { maxPendingPerEndpoint: 3 },
      },
    });
    try {
      const owner = await createUser(inst);
      // Events first, endpoint second: no fan-out job exists that another instance's runner
      // could pick up, so the one fan-out below sees all five events at once.
      for (let i = 0; i < 5; i++) await createTicket(local, owner, { subject: `B${String(i)}` });
      const ep = await createEndpoint(owner, '/backlog', ['ticket.created'], local);
      await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
        local.api.integrations.webhooks.fanout(owner.workspaceId, 1, 1_000),
      );
      const list = await deliveriesOf(owner, ep.endpoint.id, local);
      expect(list).toHaveLength(5);
      // Three were accepted into the backlog (their later fate does not matter here)...
      expect(list.filter((d) => d.status !== 'dead')).toHaveLength(3);
      // ...and the two beyond the cap were dead-lettered as backlog_full.
      const dead = list.filter((d) => d.status === 'dead') as unknown as { lastError: string }[];
      expect(dead.map((d) => d.lastError)).toEqual(['backlog_full', 'backlog_full']);
      const endpoint = (
        await request(local.app)
          .get(`${ws(owner)}/webhooks`)
          .set(bearer(owner.accessToken))
      ).body.endpoints[0];
      expect(endpoint).toMatchObject({ enabled: false, disabledReason: 'failing' });
      await local.api.background.drain();
      expect(
        readOutbox(local.outbox).some(
          (m) => m.to === owner.email && m.subject.includes('disabled'),
        ),
      ).toBe(true);
    } finally {
      await local.api.stop();
    }
  });
});
