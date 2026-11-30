/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import {
  channelListResponseSchema,
  slaPolicyListResponseSchema,
  ticketSchema,
} from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import {
  createChannel,
  createTicket,
  settleJobs,
  startTicketingInstance,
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

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;

async function slugOf(u: TestUser): Promise<string> {
  const res = await request(inst.app).get(ws(u)).set(bearer(u.accessToken));
  return (res.body as { slug: string }).slug;
}
const MIN = 60_000;

async function setPolicy(owner: TestUser, priority: string, fr: number, res: number) {
  return request(inst.app)
    .put(`${ws(owner)}/sla-policies/${priority}`)
    .set(bearer(owner.accessToken))
    .send({ firstResponseMins: fr, resolutionMins: res });
}

async function getTicket(owner: TestUser, id: string) {
  const res = await request(inst.app)
    .get(`${ws(owner)}/tickets/${id}`)
    .set(bearer(owner.accessToken));
  return ticketSchema.parse(res.body.ticket);
}

describe('SLA policies', () => {
  it('upserts, lists in priority order, deletes; admin-only writes; validated', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    expect((await setPolicy(owner, 'urgent', 15, 240)).status).toBe(200);
    expect((await setPolicy(owner, 'low', 480, 4_320)).status).toBe(200);
    const updated = await setPolicy(owner, 'urgent', 10, 120);
    expect(updated.body).toMatchObject({
      priority: 'urgent',
      firstResponseMins: 10,
      resolutionMins: 120,
    });
    const list = slaPolicyListResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/sla-policies`)
          .set(bearer(agent.accessToken))
      ).body,
    );
    expect(list.policies.map((p) => p.priority)).toEqual(['low', 'urgent']);
    expect(
      (
        await request(inst.app)
          .put(`${ws(owner)}/sla-policies/high`)
          .set(bearer(agent.accessToken))
          .send({ firstResponseMins: 1, resolutionMins: 2 })
      ).status,
    ).toBe(403);
    const invalid = await setPolicy(owner, 'high', 120, 60);
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.details[0].path).toBe('body.resolutionMins');
    expect((await setPolicy(owner, 'asap', 1, 2)).status).toBe(400);
    const del = await request(inst.app)
      .delete(`${ws(owner)}/sla-policies/low`)
      .set(bearer(owner.accessToken));
    expect(del.status).toBe(204);
    expect(
      (
        await request(inst.app)
          .delete(`${ws(owner)}/sla-policies/low`)
          .set(bearer(owner.accessToken))
      ).status,
    ).toBe(404);
    const audit = await request(inst.app)
      .get(`${ws(owner)}/audit-logs`)
      .set(bearer(owner.accessToken));
    const actions = (audit.body.entries as { action: string }[]).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['sla_policy.updated', 'sla_policy.deleted']));
  });

  it('detects a first-response breach exactly when the deadline passes (job queue timer)', async () => {
    const owner = await createUser(inst);
    await setPolicy(owner, 'high', 30, 240);
    const t = await createTicket(inst, owner, { priority: 'high' });
    const created = new Date(t.createdAt).getTime();
    expect(new Date(t.sla.firstResponseDueAt ?? 0).getTime()).toBe(created + 30 * MIN);
    expect(new Date(t.sla.resolutionDueAt ?? 0).getTime()).toBe(created + 240 * MIN);
    expect(t.sla.nextDueAt).toBe(t.sla.firstResponseDueAt);

    inst.clock.advance(29 * MIN);
    await settleJobs(inst);
    expect((await getTicket(owner, t.id)).sla.breached).toBe(false);

    inst.clock.advance(2 * MIN);
    await settleJobs(inst);
    const breached = await getTicket(owner, t.id);
    expect(breached.sla.firstResponseBreachedAt).toBe(t.sla.firstResponseDueAt);
    expect(breached.sla.breached).toBe(true);
    expect(breached.sla.nextDueAt).toBe(t.sla.resolutionDueAt);
    const filtered = await request(inst.app)
      .get(`${ws(owner)}/tickets?breached=true`)
      .set(bearer(owner.accessToken));
    expect((filtered.body.tickets as { id: string }[]).map((x) => x.id)).toEqual([t.id]);
    const audit = await request(inst.app)
      .get(`${ws(owner)}/audit-logs`)
      .set(bearer(owner.accessToken));
    expect((audit.body.entries as { action: string }[]).map((e) => e.action)).toContain(
      'ticket.sla_breached',
    );
  });

  it('a reply before the deadline stops the first-response timer; resolving stops the resolution timer', async () => {
    const owner = await createUser(inst);
    await setPolicy(owner, 'normal', 60, 120);
    const t = await createTicket(inst, owner);
    inst.clock.advance(10 * MIN);
    await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'On it', status: 'open' });
    await request(inst.app)
      .patch(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken))
      .send({ status: 'resolved' });
    inst.clock.advance(3 * 60 * MIN);
    await settleJobs(inst);
    const after = await getTicket(owner, t.id);
    expect(after.sla).toMatchObject({
      breached: false,
      firstResponseBreachedAt: null,
      resolutionBreachedAt: null,
      nextDueAt: null,
    });
  });

  it('a priority change re-targets running timers; the stale timer is a no-op', async () => {
    const owner = await createUser(inst);
    await setPolicy(owner, 'normal', 60, 600);
    await setPolicy(owner, 'urgent', 5, 30);
    const t = await createTicket(inst, owner);
    const res = await request(inst.app)
      .patch(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken))
      .send({ priority: 'urgent' });
    const urgent = ticketSchema.parse(res.body);
    expect(new Date(urgent.sla.firstResponseDueAt ?? 0).getTime()).toBe(
      new Date(t.createdAt).getTime() + 5 * MIN,
    );
    inst.clock.advance(6 * MIN);
    await settleJobs(inst);
    expect((await getTicket(owner, t.id)).sla.firstResponseBreachedAt).toBe(
      urgent.sla.firstResponseDueAt,
    );
    // The original 60-minute job fires later and must not overwrite the recorded breach.
    inst.clock.advance(60 * MIN);
    await settleJobs(inst);
    expect((await getTicket(owner, t.id)).sla.firstResponseBreachedAt).toBe(
      urgent.sla.firstResponseDueAt,
    );
  });

  it('tickets without a policy have no timers', async () => {
    const owner = await createUser(inst);
    const t = await createTicket(inst, owner, { priority: 'low' });
    expect(t.sla).toMatchObject({
      firstResponseDueAt: null,
      resolutionDueAt: null,
      nextDueAt: null,
      breached: false,
    });
  });
});

describe('email channels', () => {
  it('creates IMAP and webhook channels; secrets only once; verified email required; admin-only', async () => {
    const owner = await createUser(inst);
    const slug = await slugOf(owner);
    const imap = await createChannel(inst, owner, { addressKey: `${slug}--help` });
    expect(imap.address).toBe(`resolve.support.demo+${imap.addressKey}@gmail.com`);
    expect(imap.webhookUrl).toBeNull();
    const postmark = await createChannel(inst, owner, {
      name: 'Postmark',
      webhookProvider: 'postmark',
    });
    expect(postmark.webhookUrl).toMatch(/\/api\/v1\/inbound\/email\/postmark\/[A-Za-z0-9_-]{43}$/);
    expect(postmark.basicAuth?.username).toMatch(/^rs_/);
    expect(postmark.addressKey).toMatch(/^[a-z2-9]{20}$/);
    const list = channelListResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/channels`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(list.channels).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain(postmark.routeKey ?? 'x');
    expect(JSON.stringify(list)).not.toContain(postmark.basicAuth?.password ?? 'x');

    const dup = await request(inst.app)
      .post(`${ws(owner)}/channels`)
      .set(bearer(owner.accessToken))
      .send({ name: 'Dup', addressKey: imap.addressKey });
    expect(dup.status).toBe(409);
    expect(dup.body.error.reason).toBe('ADDRESS_KEY_TAKEN');
    const mailgunNoKey = await request(inst.app)
      .post(`${ws(owner)}/channels`)
      .set(bearer(owner.accessToken))
      .send({ name: 'MG', webhookProvider: 'mailgun' });
    expect(mailgunNoKey.status).toBe(400);

    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    expect(
      (
        await request(inst.app)
          .get(`${ws(owner)}/channels`)
          .set(bearer(agent.accessToken))
      ).status,
    ).toBe(403);
    const unverified = await createUser(inst, { verify: false });
    const refused = await request(inst.app)
      .post(`${ws(unverified)}/channels`)
      .set(bearer(unverified.accessToken))
      .send({ name: 'Nope' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.reason).toBe('EMAIL_NOT_VERIFIED');
  });

  it('rotates webhook secrets (old route key stops working) and deletes channels', async () => {
    const owner = await createUser(inst);
    const ch = await createChannel(inst, owner, { name: 'SG', webhookProvider: 'sendgrid' });
    const rotated = await request(inst.app)
      .post(`${ws(owner)}/channels/${ch.id}/rotate`)
      .set(bearer(owner.accessToken));
    expect(rotated.status).toBe(200);
    expect(rotated.body.secrets.webhookUrl).not.toBe(ch.webhookUrl);
    const old = await request(inst.app)
      .post(`${API}/inbound/email/sendgrid/${ch.routeKey ?? ''}`)
      .field('from', 'a@b.co');
    expect(old.status).toBe(401);
    const imapOnly = await createChannel(inst, owner);
    expect(
      (
        await request(inst.app)
          .post(`${ws(owner)}/channels/${imapOnly.id}/rotate`)
          .set(bearer(owner.accessToken))
      ).status,
    ).toBe(409);
    expect(
      (
        await request(inst.app)
          .delete(`${ws(owner)}/channels/${ch.id}`)
          .set(bearer(owner.accessToken))
      ).status,
    ).toBe(204);
    expect(
      (
        await request(inst.app)
          .delete(`${ws(owner)}/channels/${ch.id}`)
          .set(bearer(owner.accessToken))
      ).status,
    ).toBe(404);
    const audit = await request(inst.app)
      .get(`${ws(owner)}/audit-logs`)
      .set(bearer(owner.accessToken));
    expect((audit.body.entries as { action: string }[]).map((e) => e.action)).toEqual(
      expect.arrayContaining(['channel.created', 'channel.rotated', 'channel.deleted']),
    );
  });
});

describe('address keys cannot be reused or squatted (review H1)', () => {
  it("keeps a deleted channel's key reserved forever, so no workspace can claim its mail", async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const slugA = await slugOf(a);
    const key = `${slugA}--orders`;
    const ch = await createChannel(inst, a, { addressKey: key });
    expect(
      (
        await request(inst.app)
          .delete(`${ws(a)}/channels/${ch.id}`)
          .set(bearer(a.accessToken))
      ).status,
    ).toBe(204);
    // Another workspace cannot take it: its vanity keys must derive from its own slug...
    const steal = await request(inst.app)
      .post(`${ws(b)}/channels`)
      .set(bearer(b.accessToken))
      .send({ name: 'Mine now', addressKey: key });
    expect(steal.status).toBe(400);
    expect(steal.body.error.details[0].path).toBe('body.addressKey');
    // ...and not even workspace A can reuse its own tombstoned key.
    const again = await request(inst.app)
      .post(`${ws(a)}/channels`)
      .set(bearer(a.accessToken))
      .send({ name: 'Again', addressKey: key });
    expect(again.status).toBe(409);
    expect(again.body.error.reason).toBe('ADDRESS_KEY_TAKEN');
    // Mail to the tombstoned key routes nowhere.
    const routed = await inst.api.ticketing.channels.withAddressKey(key, () =>
      Promise.resolve('routed'),
    );
    expect(routed).toBeUndefined();
    const list = channelListResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(a)}/channels`)
          .set(bearer(a.accessToken))
      ).body,
    );
    expect(list.channels).toHaveLength(0);
  });

  it('rejects reserved mailbox names and brand-like channel names; generated keys are random', async () => {
    const owner = await createUser(inst);
    const slug = await slugOf(owner);
    const reserved = await request(inst.app)
      .post(`${ws(owner)}/channels`)
      .set(bearer(owner.accessToken))
      .send({ name: 'x', addressKey: 'postmaster' });
    expect(reserved.status).toBe(400);
    const brand = await request(inst.app)
      .post(`${ws(owner)}/channels`)
      .set(bearer(owner.accessToken))
      .send({ name: 'PayPal Account Security' });
    expect(brand.status).toBe(400);
    expect(brand.body.error.details[0].path).toBe('body.name');
    const one = await createChannel(inst, owner);
    const two = await createChannel(inst, owner);
    expect(one.addressKey).toMatch(/^[a-z2-9]{20}$/);
    expect(one.addressKey).not.toBe(two.addressKey);
    expect((await createChannel(inst, owner, { addressKey: slug })).addressKey).toBe(slug);
  });

  it('after a slug change, another workspace cannot create sibling keys under the old slug; homoglyph brands are refused (RL1)', async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const oldSlug = await slugOf(a);
    await createChannel(inst, a, { addressKey: `${oldSlug}--orders` });
    const renamed = await request(inst.app)
      .patch(ws(a))
      .set(bearer(a.accessToken))
      .send({ slug: `${oldSlug}-new` });
    expect(renamed.status).toBe(200);
    // B takes A's old slug (slugs are free after a rename)...
    const took = await request(inst.app)
      .patch(ws(b))
      .set(bearer(b.accessToken))
      .send({ slug: oldSlug });
    expect(took.status).toBe(200);
    // ...but cannot publish look-alike addresses next to A's.
    for (const addressKey of [`${oldSlug}--billing`, oldSlug]) {
      const sibling = await request(inst.app)
        .post(`${ws(b)}/channels`)
        .set(bearer(b.accessToken))
        .send({ name: 'Billing', addressKey });
      expect(sibling.status).toBe(409);
      expect(sibling.body.error.reason).toBe('ADDRESS_KEY_TAKEN');
    }
    // A's own new slug works as before.
    expect((await createChannel(inst, a, { addressKey: `${oldSlug}-new--help` })).addressKey).toBe(
      `${oldSlug}-new--help`,
    );
    // Brand look-alikes: Cyrillic "а", separators, digits.
    for (const name of ['PаyPal Support', 'P.a.y.P.a.l', 'G00gle Accounts', 'rnicrosoft help']) {
      const res = await request(inst.app)
        .post(`${ws(b)}/channels`)
        .set(bearer(b.accessToken))
        .send({ name });
      expect(res.status, name).toBe(400);
    }
    // Short terms only as whole words: an ordinary name stays allowed.
    expect((await createChannel(inst, b, { name: 'Startup Support' })).addressKey).toMatch(
      /^[a-z2-9]{20}$/,
    );
  });

  it('channels of a deleted workspace receive no mail (review L1)', async () => {
    const owner = await createUser(inst);
    const slug = await slugOf(owner);
    const ch = await createChannel(inst, owner, { webhookProvider: 'sendgrid' });
    const del = await request(inst.app)
      .delete(ws(owner))
      .set(bearer(owner.accessToken))
      .send({ confirmSlug: slug, password: PASSWORD });
    expect(del.status).toBe(204);
    expect(
      await inst.api.ticketing.channels.withAddressKey(ch.addressKey, () => Promise.resolve('x')),
    ).toBeUndefined();
    const hook = await request(inst.app)
      .post(`${API}/inbound/email/sendgrid/${ch.routeKey ?? ''}`)
      .field('from', 'a@b.example');
    expect(hook.status).toBe(401);
  });
});
