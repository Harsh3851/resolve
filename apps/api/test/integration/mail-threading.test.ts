/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { ticketDetailResponseSchema, ticketListResponseSchema } from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ticketingModels } from '../../src/infra/mongo/models/ticketing.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import {
  QUOTED_ID_LOOKBACK_MS,
  inboundQuotingFilter,
} from '../../src/modules/tickets/repository.js';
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

/*
 * Threading when the transport replaces our Message-ID (production QA finding F2, ADR-0020).
 * The Gmail API delivers a reply under its own id (`<CA...@mail.gmail.com>`), not the one we mint
 * and store, and that id cannot be read back. The customer's client then quotes Gmail's id. These
 * tests play that customer: every reply quotes a Gmail-style id that is stored nowhere.
 */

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

const ANN = 'ann.customer@example.com';
let seq = 0;
const customerId = () => `c${String(Date.now())}.${String(++seq)}@mail.example.com`;
/** What Gmail puts in place of the Message-ID we sent. */
const gmailId = () => `CAKFthread${String(Date.now())}x${String(++seq)}@mail.gmail.com`;
const spfPass = (address: string) =>
  `Pass (sender SPF authorized) identity=mailfrom; client-ip=192.0.2.1; envelope-from=${address}`;

interface Inbound {
  from?: string;
  /** Recipient; the channel's webhook address unless the reply went to the Reply-To. */
  to?: string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  verified?: boolean;
}

async function deliver(c: CreatedChannel, mail: Inbound = {}): Promise<string> {
  const from = mail.from ?? ANN;
  const messageId = mail.messageId ?? customerId();
  const headers: Record<string, string> = { 'Message-ID': `<${messageId}>` };
  if (mail.inReplyTo) headers['In-Reply-To'] = `<${mail.inReplyTo}>`;
  if (mail.references) headers['References'] = mail.references.map((id) => `<${id}>`).join(' ');
  if (mail.verified !== false) headers['Received-SPF'] = spfPass(from);
  const basic = `Basic ${Buffer.from(`${c.basicAuth?.username ?? ''}:${c.basicAuth?.password ?? ''}`).toString('base64')}`;
  const res = await request(inst.app)
    .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
    .set('Authorization', basic)
    .send({
      MessageID: `pm-${String(++seq)}`,
      FromFull: { Email: from, Name: 'Customer' },
      ToFull: [{ Email: mail.to ?? 'support@inbound.example.com', Name: '' }],
      Subject: mail.subject ?? 'Where is my order?',
      TextBody: 'It has been two weeks.',
      Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })),
    });
  expect(res.body.status).toBe('accepted');
  return messageId;
}

async function tickets(owner: TestUser) {
  const res = await request(inst.app)
    .get(`${API}/workspaces/${owner.workspaceId}/tickets?limit=100`)
    .set(bearer(owner.accessToken));
  return ticketListResponseSchema.parse(res.body).tickets;
}

/** Sends an agent reply and returns the mail as it was handed to the transport. */
async function agentReply(owner: TestUser, ticketId: string, text: string) {
  const res = await request(inst.app)
    .post(`${API}/workspaces/${owner.workspaceId}/tickets/${ticketId}/replies`)
    .set(bearer(owner.accessToken))
    .send({ text });
  expect(res.status).toBe(201);
  await settleJobs(inst);
  const mail = ticketMails(inst, ANN).at(-1);
  if (!mail?.threading?.replyTo) throw new Error('fixture: reply mail without Reply-To');
  expect(mail.threading.messageId).toBe(res.body.message.email.messageId);
  return { ...mail.threading, replyTo: mail.threading.replyTo, subject: mail.subject };
}

/** A conversation the customer started and an agent answered once. */
async function answeredTicket() {
  const owner = await createUser(inst);
  const channel = await createChannel(inst, owner, { webhookProvider: 'postmark' });
  const first = await deliver(channel);
  const [ticket] = await tickets(owner);
  if (!ticket) throw new Error('fixture');
  const reply = await agentReply(owner, ticket.id, 'Shipped today.');
  expect(reply.inReplyTo).toBe(first);
  expect(reply.replyTo).toMatch(/^resolve\.support\.demo\+[a-z0-9-]+\.[a-z0-9]{16,32}@gmail\.com$/);
  return { owner, channel, ticket, first, reply };
}

describe('inbound threading when the transport replaced our Message-ID', () => {
  it('a reply with the token threads, and the next reply quotes the ids the customer holds', async () => {
    const { owner, channel, ticket, first, reply } = await answeredTicket();
    const delivered = gmailId();
    // A client that keeps only the parent in References: nothing in the headers is stored here.
    const answer = await deliver(channel, {
      to: reply.replyTo,
      subject: `Re: ${reply.subject}`,
      inReplyTo: delivered,
      references: [delivered],
    });
    const list = await tickets(owner);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: ticket.id, counts: { inbound: 2, outbound: 1 } });

    const next = await agentReply(owner, ticket.id, 'Anything else?');
    // In-Reply-To: the customer's own latest mail. References: the conversation as their mailbox
    // knows it, so the id Gmail delivered our first reply under is there, before their answer.
    expect(next.inReplyTo).toBe(answer);
    expect(next.references).toEqual([first, reply.messageId, delivered, answer]);
    expect(next.replyTo).toBe(reply.replyTo);
  });

  it('a reply whose In-Reply-To is the Gmail id threads without the token', async () => {
    const { owner, channel, ticket, first } = await answeredTicket();
    const delivered = gmailId();
    // Sent to the channel address (no token). References carry the customer's own first mail.
    await deliver(channel, { inReplyTo: delivered, references: [first, delivered] });
    expect(await tickets(owner)).toHaveLength(1);

    // Later their client quotes only the Gmail id. It is known by now: their earlier mail quoted it.
    await deliver(channel, { inReplyTo: delivered });
    await deliver(channel, { references: [delivered] });
    const list = await tickets(owner);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: ticket.id, counts: { inbound: 4, outbound: 1 } });

    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets/${ticket.id}`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(detail.messages.filter((m) => m.direction === 'in')).toHaveLength(4);
  });

  it('a reply with neither the token nor a known id opens a new ticket, whatever its subject', async () => {
    const { owner, channel, ticket, reply } = await answeredTicket();
    expect(reply.subject).toBe(`Re: Where is my order? [#${String(ticket.number)}]`);
    const unknown = gmailId();
    // The "[#n]" in the subject is for people: it is not a threading key.
    await deliver(channel, {
      subject: `Re: ${reply.subject}`,
      inReplyTo: unknown,
      references: [unknown],
    });
    const list = await tickets(owner);
    expect(list).toHaveLength(2);
    expect(list.find((t) => t.id === ticket.id)?.counts).toMatchObject({ inbound: 1, outbound: 1 });
    expect(list.find((t) => t.id !== ticket.id)).toMatchObject({
      subject: `Re: ${reply.subject}`,
      counts: { inbound: 1, outbound: 0 },
    });
  });

  it('an id learned from one customer never threads mail from anyone else, nor unverified mail', async () => {
    const { owner, channel, ticket, reply } = await answeredTicket();
    const delivered = gmailId();
    await deliver(channel, { to: reply.replyTo, inReplyTo: delivered, references: [delivered] });
    expect(await tickets(owner)).toHaveLength(1);

    // Someone else (authenticated as themselves) quotes the same id: their own new ticket.
    await deliver(channel, {
      from: 'mallory@elsewhere.example',
      subject: 'Re: Where is my order?',
      inReplyTo: delivered,
      references: [delivered],
    });
    // The customer's address without authentication (a spoofed From): a new, flagged ticket that
    // points at the conversation it claimed to continue.
    await deliver(channel, {
      subject: 'Re: Where is my order? (spoof)',
      inReplyTo: delivered,
      verified: false,
    });
    const list = await tickets(owner);
    expect(list).toHaveLength(3);
    expect(list.find((t) => t.id === ticket.id)?.counts).toMatchObject({ inbound: 2, outbound: 1 });
    const other = list.find((t) => t.customer.email === 'mallory@elsewhere.example');
    expect(other).toMatchObject({ counts: { inbound: 1 }, possibleDuplicateOfId: null });
    expect(list.find((t) => t.subject.endsWith('(spoof)'))).toMatchObject({
      unverifiedSender: true,
      possibleDuplicateOfId: ticket.id,
    });
  });

  it('a spoofed mail never teaches an id: the real customer is not threaded onto it (review H1)', async () => {
    const { owner, channel, ticket } = await answeredTicket();
    const delivered = gmailId();
    // From = the customer's address, authentication failed, quoting an id nobody stored.
    await deliver(channel, { subject: 'Urgent (spoof)', inReplyTo: delivered, verified: false });
    let list = await tickets(owner);
    expect(list).toHaveLength(2);
    const spoof = list.find((t) => t.subject === 'Urgent (spoof)');
    expect(spoof).toMatchObject({ unverifiedSender: true, counts: { inbound: 1 } });

    // The real customer, authenticated, no token, quoting only that id.
    await deliver(channel, { subject: 'Re: Where is my order?', inReplyTo: delivered });
    list = await tickets(owner);
    // Never appended under the attacker's text; nothing authenticated ever quoted the id, so the
    // mail opens its own ticket.
    expect(list.find((t) => t.id === spoof?.id)?.counts).toMatchObject({ inbound: 1 });
    expect(list).toHaveLength(3);
    expect(list.find((t) => t.id === ticket.id)?.counts).toMatchObject({ inbound: 1 });
    const own = list.find((t) => t.id !== ticket.id && t.id !== spoof?.id);
    expect(own).toMatchObject({ unverifiedSender: false, counts: { inbound: 1, outbound: 0 } });

    // Once an authenticated reply has quoted it (here with the token), it counts, and it leads
    // to the ticket that reply reached (the newest mail that quoted it), not to the spoof.
    inst.clock.advance(60_000);
    const { replyTo } = await agentReply(owner, ticket.id, 'Still on its way.');
    await deliver(channel, { to: replyTo, inReplyTo: delivered });
    await deliver(channel, { inReplyTo: delivered });
    list = await tickets(owner);
    expect(list).toHaveLength(3);
    expect(list.find((t) => t.id === ticket.id)?.counts).toMatchObject({ inbound: 3 });
    expect(list.find((t) => t.id === spoof?.id)?.counts).toMatchObject({ inbound: 1 });
  });

  it('a ticket in the trash does not hide the live one the id was quoted in (review L1)', async () => {
    const { owner, channel, ticket, reply } = await answeredTicket();
    const delivered = gmailId();
    const trash = (id: string) =>
      request(inst.app)
        .delete(`${API}/workspaces/${owner.workspaceId}/tickets/${id}`)
        .set(bearer(owner.accessToken));
    const restore = (id: string) =>
      request(inst.app)
        .post(`${API}/workspaces/${owner.workspaceId}/ticket-trash/${id}/restore`)
        .set(bearer(owner.accessToken));

    await deliver(channel, { to: reply.replyTo, inReplyTo: delivered });
    // While the ticket is in the trash the same id opens a second ticket, which quotes it too.
    expect((await trash(ticket.id)).status).toBeLessThan(300);
    inst.clock.advance(60_000);
    await deliver(channel, { subject: 'Second', inReplyTo: delivered });
    const second = (await tickets(owner)).find((t) => t.subject === 'Second');
    if (!second) throw new Error('fixture');
    // Now the newer quoting mail is in the trash and the older one is live again.
    expect((await restore(ticket.id)).status).toBeLessThan(300);
    expect((await trash(second.id)).status).toBeLessThan(300);
    inst.clock.advance(60_000);

    await deliver(channel, { subject: 'Third', inReplyTo: delivered });
    const list = await tickets(owner);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: ticket.id, counts: { inbound: 3, outbound: 1 } });
  });

  it('quoted ids count for 180 days, and the lookup runs on the customer index (review L2)', async () => {
    const { owner, channel, ticket, first, reply } = await answeredTicket();
    const delivered = gmailId();
    await deliver(channel, { to: reply.replyTo, inReplyTo: delivered });

    const models = ticketingModels(stores.mongo.connection);
    const plan = await runAsSystem('test: explain the quoted-id lookup', async () => {
      const mail = await models.messages
        .findOne({ workspaceId: owner.workspaceId, 'email.messageId': first })
        .lean();
      if (!mail?.authorId) throw new Error('fixture');
      const since = new Date(inst.clock.now().getTime() - QUOTED_ID_LOOKBACK_MS);
      const filter = inboundQuotingFilter(owner.workspaceId, mail.authorId, [delivered], since);
      // The filter finds the authenticated reply that quoted the id.
      expect(await models.messages.countDocuments(filter)).toBe(1);
      return JSON.stringify(
        await models.messages.find(filter).sort({ createdAt: -1 }).explain('queryPlanner'),
      );
    });
    const winning = plan.slice(plan.indexOf('"winningPlan"'), plan.indexOf('"rejectedPlans"'));
    expect(winning).toContain('"indexName":"workspaceId_1_authorId_1_createdAt_-1"');
    expect(winning).not.toContain('COLLSCAN');
    // The index provides the order: no in-memory sort of the customer's mail.
    expect(winning).not.toContain('"stage":"SORT"');

    // One day short of the window the id still threads; past it the mail opens a new ticket.
    inst.clock.advance(QUOTED_ID_LOOKBACK_MS - 86_400_000);
    await deliver(channel, { inReplyTo: delivered });
    expect(await tickets(owner)).toHaveLength(1);
    inst.clock.advance(QUOTED_ID_LOOKBACK_MS + 86_400_000);
    await deliver(channel, { subject: 'Much later', inReplyTo: delivered });
    const list = await tickets(owner);
    expect(list).toHaveLength(2);
    expect(list.find((t) => t.id === ticket.id)?.counts).toMatchObject({ inbound: 3 });
  });

  it('with a transport that keeps our Message-ID the headers are what they always were', async () => {
    const { owner, channel, ticket, first, reply } = await answeredTicket();
    // SMTP: the customer's client quotes the id we stored.
    const answer = await deliver(channel, {
      inReplyTo: reply.messageId,
      references: [first, reply.messageId],
    });
    expect(await tickets(owner)).toHaveLength(1);
    const next = await agentReply(owner, ticket.id, 'Anything else?');
    expect(next.inReplyTo).toBe(answer);
    expect(next.references).toEqual([first, reply.messageId, answer]);
  });
});
