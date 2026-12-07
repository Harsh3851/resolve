/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import {
  bulkTicketsResponseSchema,
  messageResponseSchema,
  messageResultSchema,
  savedViewListResponseSchema,
  savedViewResponseSchema,
  ticketCountsResponseSchema,
  ticketMessagesResponseSchema,
  ticketDetailResponseSchema,
  ticketListResponseSchema,
  ticketSchema,
} from '@resolve/shared';
import request from 'supertest';
import { MailQuotaError } from '../../src/infra/mail/guarded-mailer.js';
import type { MailMessage } from '../../src/infra/mail/mailer.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addMember,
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
  clockAfter,
  createChannel,
  createTicket,
  settleJobs,
  startTicketingInstance,
  ticketMails,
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

async function apiKey(owner: TestUser, scopes: string[]): Promise<string> {
  const res = await request(inst.app)
    .post(`${ws(owner)}/api-keys`)
    .set(bearer(owner.accessToken))
    .send({ name: 'integration', scopes });
  return (res.body as { secret: string }).secret;
}

async function auditActions(owner: TestUser): Promise<string[]> {
  await settleJobs(inst);
  const res = await request(inst.app)
    .get(`${ws(owner)}/audit-logs?limit=100`)
    .set(bearer(owner.accessToken));
  return (res.body.entries as { action: string }[]).map((e) => e.action);
}

describe('ticket lifecycle', () => {
  it('creates a ticket with a first inbound message, numbered per workspace, audited', async () => {
    const owner = await createUser(inst);
    const t1 = await createTicket(inst, owner, { priority: 'high', tags: ['Billing', 'billing'] });
    const t2 = await createTicket(inst, owner);
    expect(t1).toMatchObject({ number: 1, status: 'open', priority: 'high', channel: 'api' });
    expect(t1.tags).toEqual(['billing']);
    expect(t2.number).toBe(2);
    expect(t1.customer.email).toBe('customer@example.com');
    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/tickets/${t1.id}`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({ direction: 'in', authorType: 'customer' });
    expect(await auditActions(owner)).toContain('ticket.created');
  });

  it('ignores a workspaceId smuggled into the body (lands in the route workspace)', async () => {
    const owner = await createUser(inst);
    const other = await createUser(inst);
    const t = await createTicket(inst, owner, { workspaceId: other.workspaceId });
    const own = await request(inst.app)
      .get(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken));
    expect(own.status).toBe(200);
    const foreign = await request(inst.app)
      .get(`${ws(other)}/tickets/${t.id}`)
      .set(bearer(other.accessToken));
    expect(foreign.status).toBe(404);
  });

  it('validates input with field paths', async () => {
    const owner = await createUser(inst);
    const res = await request(inst.app)
      .post(`${ws(owner)}/tickets`)
      .set(bearer(owner.accessToken))
      .send({ subject: '', customer: { email: 'nope' }, text: '   ', priority: 'asap' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    const paths = (res.body.error.details as { path: string }[]).map((d) => d.path);
    expect(paths).toEqual(
      expect.arrayContaining(['body.subject', 'body.customer.email', 'body.text', 'body.priority']),
    );
    // Operator injection: bracket keys are not parsed into objects (ignored), JSON is not an enum.
    await createTicket(inst, owner);
    await request(inst.app)
      .patch(`${ws(owner)}/tickets/${(await createTicket(inst, owner)).id}`)
      .set(bearer(owner.accessToken))
      .send({ status: 'closed' });
    const bracket = await request(inst.app)
      .get(`${ws(owner)}/tickets?status[$ne]=open`)
      .set(bearer(owner.accessToken));
    expect(bracket.status).toBe(200);
    expect(bracket.body.tickets).toHaveLength(2);
    const json = await request(inst.app)
      .get(`${ws(owner)}/tickets?status=${encodeURIComponent('{"$ne":"open"}')}`)
      .set(bearer(owner.accessToken));
    expect(json.status).toBe(400);
  });

  it('updates status, priority, tags and category; reopen clears resolution timestamps', async () => {
    const owner = await createUser(inst);
    const t = await createTicket(inst, owner);
    const patch = (body: object) =>
      request(inst.app)
        .patch(`${ws(owner)}/tickets/${t.id}`)
        .set(bearer(owner.accessToken))
        .send(body);
    const resolved = ticketSchema.parse(
      (await patch({ status: 'resolved', priority: 'urgent', tags: ['vip'], category: 'Shipping' }))
        .body,
    );
    expect(resolved).toMatchObject({
      status: 'resolved',
      priority: 'urgent',
      tags: ['vip'],
      category: 'Shipping',
    });
    expect(resolved.resolvedAt).not.toBeNull();
    const reopened = ticketSchema.parse((await patch({ status: 'open' })).body);
    expect(reopened.resolvedAt).toBeNull();
    expect((await patch({})).status).toBe(400);
    expect(await auditActions(owner)).toContain('ticket.updated');
  });

  it('assigns only to members who can work tickets', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
    const outsider = await createUser(inst);
    const t = await createTicket(inst, owner);
    const assign = (assigneeId: string | null) =>
      request(inst.app)
        .post(`${ws(owner)}/tickets/${t.id}/assign`)
        .set(bearer(owner.accessToken))
        .send({ assigneeId });
    expect((await assign(agent.userId)).body.assigneeId).toBe(agent.userId);
    for (const bad of [viewer.userId, outsider.userId]) {
      const res = await assign(bad);
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].path).toBe('body.assigneeId');
    }
    expect((await assign(null)).body.assigneeId).toBeNull();
    const mine = await request(inst.app)
      .get(`${ws(owner)}/tickets?assignee=none`)
      .set(bearer(owner.accessToken));
    expect(mine.body.tickets).toHaveLength(1);
    expect(await auditActions(owner)).toContain('ticket.assigned');
  });

  it('adds internal notes that are never emailed', async () => {
    const owner = await createUser(inst);
    const t = await createTicket(inst, owner);
    const res = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/notes`)
      .set(bearer(owner.accessToken))
      .send({ text: 'Customer is a VIP' });
    expect(res.status).toBe(201);
    const result = messageResultSchema.parse(res.body);
    expect(result.message).toMatchObject({ direction: 'internal', delivery: null, email: null });
    expect(result.ticket.counts.notes).toBe(1);
    await settleJobs(inst);
    expect(ticketMails(inst)).toHaveLength(0);
  });
});

describe('replies and outbound email', () => {
  it('queues the reply, sends it with threading headers, records the first response', async () => {
    const owner = await createUser(inst);
    const channel = await createChannel(inst, owner);
    const t = await createTicket(inst, owner, { customer: { email: 'reply.target@example.com' } });
    const res = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({
        text: 'Sorry about that!\n\nA replacement is on its way.',
        html: '<p onclick="x()">Sorry<script>alert(1)</script></p>',
      });
    expect(res.status).toBe(201);
    const result = messageResultSchema.parse(res.body);
    expect(result.message.delivery).toMatchObject({ status: 'queued', attempts: 0 });
    expect(result.message.html).toBe('<p>Sorry</p>');
    expect(result.ticket.status).toBe('pending');
    expect(result.ticket.firstResponseAt).not.toBeNull();
    await settleJobs(inst);
    const mails = ticketMails(inst, 'reply.target@example.com');
    expect(mails).toHaveLength(1);
    const mail = mails[0];
    expect(mail?.subject).toBe(`Re: Order arrived damaged [#${String(t.number)}]`);
    expect(mail?.threading?.messageId).toBe(result.message.email?.messageId);
    expect(mail?.threading?.messageId).toMatch(/@resolve\.test$/);
    expect(mail?.threading?.replyTo).toMatch(
      new RegExp(`^resolve\\.support\\.demo\\+${channel.addressKey}\\.[a-f0-9]{24}@gmail\\.com$`),
    );
    expect(mail?.fromName).toBe('Support via Resolve');
    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/tickets/${t.id}`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(detail.messages.at(-1)?.delivery).toMatchObject({ status: 'sent', attempts: 1 });
    expect(await auditActions(owner)).toContain('ticket.replied');
  });

  it('retries a failing send with backoff, dead-letters it, and replays it on request', async () => {
    const failing = { fail: true };
    const sent: string[] = [];
    const local = startTicketingInstance(stores, {
      // The shared instance's runner must not claim the reply: its mailer would deliver it.
      clock: clockAfter(inst),
      mailer: {
        send: (m) => {
          if (m.tag === 'ticket_reply' && failing.fail)
            return Promise.reject(new Error('smtp 421 try later'));
          sent.push(m.tag);
          return Promise.resolve();
        },
      },
    });
    try {
      // Accounts are created through the shared instance (its outbox carries the verify mail).
      const owner = await createUser(inst);
      const t = await createTicket(local, owner);
      const reply = messageResultSchema.parse(
        (
          await request(local.app)
            .post(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}/replies`)
            .set(bearer(owner.accessToken))
            .send({ text: 'hello' })
        ).body,
      );
      const job = () =>
        runAsSystem('test: inspect job', () =>
          local.api.ticketing.queue.findByKey(`mail:${reply.message.id}`, owner.workspaceId),
        );
      await settleJobs(local, { followRetries: false });
      expect(await job()).toMatchObject({ status: 'queued', attempts: 1 });
      const firstRetryAt = (await job())?.runAt.getTime() ?? 0;
      // Equal jitter: at least half the 1 s base delay, at most the full delay.
      expect(firstRetryAt - local.clock.now().getTime()).toBeGreaterThanOrEqual(500);
      expect(firstRetryAt - local.clock.now().getTime()).toBeLessThanOrEqual(1_000);
      local.clock.advance(5_000);
      await settleJobs(local, { followRetries: false });
      local.clock.advance(5_000);
      await settleJobs(local, { followRetries: false });
      expect(await job()).toMatchObject({ status: 'dead', attempts: 3 });
      expect((await job())?.lastError).toContain('smtp 421');
      const detail = (
        await request(local.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}`)
          .set(bearer(owner.accessToken))
      ).body;
      const out = (
        detail.messages as {
          direction: string;
          delivery: { status: string; attempts: number; lastError: string };
        }[]
      ).find((m) => m.direction === 'out');
      expect(out?.delivery).toMatchObject({ status: 'failed', attempts: 3 });
      expect(out?.delivery.lastError).toContain('smtp 421');
      expect(await auditActions2(local, owner)).toContain('ticket.delivery_failed');

      failing.fail = false;
      const retry = await request(local.app)
        .post(
          `${API}/workspaces/${owner.workspaceId}/tickets/${t.id}/messages/${reply.message.id}/retry`,
        )
        .set(bearer(owner.accessToken));
      expect(retry.status).toBe(200);
      expect(retry.body.message.delivery.status).toBe('queued');
      await settleJobs(local);
      const finalJob = await job();
      expect(finalJob, JSON.stringify(finalJob)).toMatchObject({ status: 'done' });
      expect(sent).toContain('ticket_reply');
      const again = await request(local.app)
        .post(
          `${API}/workspaces/${owner.workspaceId}/tickets/${t.id}/messages/${reply.message.id}/retry`,
        )
        .set(bearer(owner.accessToken));
      expect(again.status).toBe(409);
      expect(again.body.error.reason).toBe('DELIVERY_NOT_FAILED');
    } finally {
      await local.api.stop();
    }
  });
});

async function auditActions2(i: TicketingInstance, owner: TestUser): Promise<string[]> {
  await settleJobs(i);
  const res = await request(i.app)
    .get(`${API}/workspaces/${owner.workspaceId}/audit-logs?limit=100`)
    .set(bearer(owner.accessToken));
  return (res.body.entries as { action: string }[]).map((e) => e.action);
}

describe('list, search and pagination', () => {
  it('filters, searches and pages with a stable cursor', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const made = [];
    for (let i = 0; i < 7; i++) {
      inst.clock.advance(1_000);
      made.push(
        await createTicket(inst, owner, {
          subject: i === 3 ? 'Refund for invoice 4471' : `Question ${String(i)}`,
          customer: { email: i % 2 ? 'odd@example.com' : 'even@example.com' },
          priority: i === 5 ? 'urgent' : 'normal',
          tags: i < 2 ? ['vip'] : [],
          assigneeId: i === 6 ? agent.userId : null,
        }),
      );
    }
    const list = async (q: string, token = owner.accessToken) =>
      ticketListResponseSchema.parse(
        (
          await request(inst.app)
            .get(`${ws(owner)}/tickets?${q}`)
            .set(bearer(token))
        ).body,
      );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(`limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.tickets.map((t) => t.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(made.map((t) => t.id).reverse());
    const asc = await list('sort=number&order=asc&limit=100');
    expect(asc.tickets.map((t) => t.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((await list('priority=urgent')).tickets.map((t) => t.id)).toEqual([made[5]?.id]);
    expect((await list('tag=vip')).tickets).toHaveLength(2);
    expect((await list('customerEmail=ODD@example.com')).tickets).toHaveLength(3);
    expect((await list('q=refund')).tickets.map((t) => t.id)).toEqual([made[3]?.id]);
    expect((await list('q=%234')).tickets.map((t) => t.number)).toEqual([4]);
    expect((await list('assignee=me', agent.accessToken)).tickets.map((t) => t.id)).toEqual([
      made[6]?.id,
    ]);
    expect((await list('status=open,pending')).tickets).toHaveLength(7);
    const bad = await request(inst.app)
      .get(`${ws(owner)}/tickets?cursor=bm90LWEtY3Vyc29y`)
      .set(bearer(owner.accessToken));
    expect(bad.status).toBe(400);
  });
});

describe('merge and bulk', () => {
  it('merges duplicates: messages move, sources close with mergedIntoId, merged tickets are read-only', async () => {
    const owner = await createUser(inst);
    const target = await createTicket(inst, owner, { tags: ['a'] });
    const dup1 = await createTicket(inst, owner, { tags: ['b'] });
    const dup2 = await createTicket(inst, owner);
    const merge = (id: string, sourceTicketIds: string[]) =>
      request(inst.app)
        .post(`${ws(owner)}/tickets/${id}/merge`)
        .set(bearer(owner.accessToken))
        .send({ sourceTicketIds });
    const res = await merge(target.id, [dup1.id, dup2.id]);
    expect(res.status).toBe(200);
    const merged = ticketSchema.parse(res.body);
    expect(merged.tags.sort()).toEqual(['a', 'b']);
    expect(merged.counts.inbound).toBe(3);
    const detail = ticketDetailResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/tickets/${target.id}`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(detail.messages.filter((m) => m.direction === 'in')).toHaveLength(3);
    expect(detail.messages.at(-1)?.text).toBe('Merged #2, #3 into this ticket.');
    const source = ticketSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/tickets/${dup1.id}`)
          .set(bearer(owner.accessToken))
      ).body.ticket,
    );
    expect(source).toMatchObject({ status: 'closed', mergedIntoId: target.id });
    const locked = await request(inst.app)
      .patch(`${ws(owner)}/tickets/${dup1.id}`)
      .set(bearer(owner.accessToken))
      .send({ status: 'open' });
    expect(locked.status).toBe(409);
    expect(locked.body.error.reason).toBe('TICKET_MERGED');
    expect((await merge(target.id, [target.id])).body.error.reason).toBe('MERGE_NOT_ALLOWED');
    expect((await merge(target.id, [dup1.id])).body.error.reason).toBe('MERGE_NOT_ALLOWED');
    expect((await merge(target.id, ['0123456789abcdef01234567'])).status).toBe(404);
    expect(await auditActions(owner)).toContain('ticket.merged');
  });

  it('applies bulk actions atomically and reports per-ticket outcomes', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const a = await createTicket(inst, owner);
    const b = await createTicket(inst, owner, { tags: ['x'] });
    const bulk = (
      action: object,
      ids = [a.id, b.id, 'aaaaaaaaaaaaaaaaaaaaaaaa'],
      token = owner.accessToken,
    ) =>
      request(inst.app)
        .post(`${ws(owner)}/tickets/bulk`)
        .set(bearer(token))
        .send({ ticketIds: ids, action });
    const res = bulkTicketsResponseSchema.parse(
      (await bulk({ type: 'addTags', tags: ['x', 'y'] })).body,
    );
    expect(res.results.map(({ id, outcome }) => ({ id, outcome }))).toEqual([
      { id: a.id, outcome: 'updated' },
      { id: b.id, outcome: 'updated' },
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', outcome: 'not_found' },
    ]);
    const again = bulkTicketsResponseSchema.parse(
      (await bulk({ type: 'addTags', tags: ['x'] })).body,
    );
    expect(again.results.slice(0, 2).map((r) => r.outcome)).toEqual(['unchanged', 'unchanged']);
    expect((await bulk({ type: 'status', status: 'resolved' })).status).toBe(200);
    expect(
      (await bulk({ type: 'assign', assigneeId: agent.userId }, [a.id], agent.accessToken)).status,
    ).toBe(200);
    const viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
    expect(
      (await bulk({ type: 'status', status: 'open' }, [a.id], viewer.accessToken)).status,
    ).toBe(403);
    expect((await bulk({ type: 'nope' })).status).toBe(400);
    const list = ticketListResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/tickets?status=resolved`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(list.tickets).toHaveLength(2);
    expect(await auditActions(owner)).toContain('ticket.bulk_updated');
  });
});

describe('API keys on ticket routes', () => {
  it('uses scopes: tickets.read lists, tickets.update creates, messages.reply replies, assign is user-only', async () => {
    const owner = await createUser(inst);
    const reader = await apiKey(owner, ['tickets.read']);
    const writer = await apiKey(owner, ['tickets.read', 'tickets.update', 'messages.reply']);
    const t = await createTicket(inst, { accessToken: writer, workspaceId: owner.workspaceId });
    expect(
      (
        await request(inst.app)
          .get(`${ws(owner)}/tickets`)
          .set(bearer(reader))
      ).status,
    ).toBe(200);
    const denied = await request(inst.app)
      .post(`${ws(owner)}/tickets`)
      .set(bearer(reader))
      .send({ subject: 's', customer: { email: 'a@b.co' }, text: 'x' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.reason).toBe('SCOPE_MISSING');
    const reply = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/replies`)
      .set(bearer(writer))
      .send({ text: 'via API' });
    expect(reply.status).toBe(201);
    expect(reply.body.message.authorType).toBe('system');
    const assign = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/assign`)
      .set(bearer(writer))
      .send({ assigneeId: null });
    expect(assign.status).toBe(401);
    expect(
      (
        await request(inst.app)
          .get(`${ws(owner)}/tickets?assignee=me`)
          .set(bearer(writer))
      ).status,
    ).toBe(400);
  });
});

describe('outbound mail abuse controls (Phase 3 review H2, M3)', () => {
  it('only verified senders may email customers (member: own email; API key: a verified owner)', async () => {
    const unverified = await createUser(inst, { verify: false });
    const t = await createTicket(inst, unverified);
    const res = await request(inst.app)
      .post(`${API}/workspaces/${unverified.workspaceId}/tickets/${t.id}/replies`)
      .set(bearer(unverified.accessToken))
      .send({ text: 'Your account is locked, verify at http://evil.example' });
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe('EMAIL_NOT_VERIFIED');
    // API keys can only be created by verified members, so an unverified workspace has none;
    // notes (never emailed) stay available.
    const note = await request(inst.app)
      .post(`${API}/workspaces/${unverified.workspaceId}/tickets/${t.id}/notes`)
      .set(bearer(unverified.accessToken))
      .send({ text: 'internal' });
    expect(note.status).toBe(201);
  });

  it('defers a reply refused by a mail quota without burning attempts, then delivers it', async () => {
    const quota = { refuse: true };
    const seen: MailMessage[] = [];
    const local = startTicketingInstance(stores, {
      // The shared instance's runner must not claim the reply: its mailer would deliver it.
      clock: clockAfter(inst),
      mailer: {
        send: (m) => {
          if (m.tag !== 'ticket_reply') return Promise.resolve();
          seen.push(m);
          return quota.refuse ? Promise.reject(new MailQuotaError('budget')) : Promise.resolve();
        },
      },
    });
    try {
      const owner = await createUser(inst);
      const t = await createTicket(local, owner);
      const reply = messageResultSchema.parse(
        (
          await request(local.app)
            .post(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}/replies`)
            .set(bearer(owner.accessToken))
            .send({ text: 'hello' })
        ).body,
      );
      await settleJobs(local, { followRetries: false });
      const jobs = await runAsSystem('test: inspect jobs', () =>
        local.api.ticketing.queue.model
          .find({ workspaceId: owner.workspaceId, type: 'mail.send' })
          .lean(),
      );
      expect(jobs.find((j) => j.idempotencyKey === `mail:${reply.message.id}`)?.status).toBe(
        'done',
      );
      const deferred = jobs.find((j) => j.idempotencyKey?.includes(':deferred:'));
      expect(deferred).toMatchObject({ status: 'queued', attempts: 0 });
      expect(deferred?.runAt.getTime()).toBeGreaterThan(local.clock.now().getTime());
      const detail = (
        await request(local.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}`)
          .set(bearer(owner.accessToken))
      ).body as {
        messages: { direction: string; delivery: { status: string; lastError: string } | null }[];
      };
      const out = detail.messages.find((m) => m.direction === 'out');
      expect(out?.delivery?.status).toBe('queued');
      expect(out?.delivery?.lastError).toMatch(/waiting for mail budget \(budget\)/);
      // The mail guard was told it is a young workspace writing to a customer who never wrote in.
      expect(seen[0]).toMatchObject({
        workspaceId: owner.workspaceId,
        workspaceYoung: true,
        unsolicited: true,
        senderUserId: owner.userId,
        fromName: 'Support via Resolve',
      });
      quota.refuse = false;
      local.clock.set((deferred?.runAt.getTime() ?? 0) + 1_000);
      await settleJobs(local);
      const after = (
        await request(local.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets/${t.id}`)
          .set(bearer(owner.accessToken))
      ).body as { messages: { direction: string; delivery: { status: string } | null }[] };
      expect(after.messages.find((m) => m.direction === 'out')?.delivery?.status).toBe('sent');
    } finally {
      await local.api.stop();
    }
  });
});

describe('web team endpoints: single message, bulk results, counts, saved views', () => {
  it("fetches one message of a ticket (never another ticket's)", async () => {
    const owner = await createUser(inst);
    const t1 = await createTicket(inst, owner);
    const t2 = await createTicket(inst, owner, { subject: 'Other' });
    const note = messageResultSchema.parse(
      (
        await request(inst.app)
          .post(`${ws(owner)}/tickets/${t1.id}/notes`)
          .set(bearer(owner.accessToken))
          .send({ text: 'Full internal note text' })
      ).body,
    );
    const got = await request(inst.app)
      .get(`${ws(owner)}/tickets/${t1.id}/messages/${note.message.id}`)
      .set(bearer(owner.accessToken));
    expect(got.status).toBe(200);
    expect(messageResponseSchema.parse(got.body).message).toMatchObject({
      id: note.message.id,
      text: 'Full internal note text',
    });
    const wrongTicket = await request(inst.app)
      .get(`${ws(owner)}/tickets/${t2.id}/messages/${note.message.id}`)
      .set(bearer(owner.accessToken));
    expect(wrongTicket.status).toBe(404);
    const other = await createUser(inst);
    const foreign = await request(inst.app)
      .get(`${ws(other)}/tickets/${t1.id}/messages/${note.message.id}`)
      .set(bearer(other.accessToken));
    expect(foreign.status).toBe(404);
  });

  it('bulk results carry the updated tickets', async () => {
    const owner = await createUser(inst);
    const t = await createTicket(inst, owner);
    const missing = '0123456789abcdef01234567';
    const res = bulkTicketsResponseSchema.parse(
      (
        await request(inst.app)
          .post(`${ws(owner)}/tickets/bulk`)
          .set(bearer(owner.accessToken))
          .send({ ticketIds: [t.id, missing], action: { type: 'status', status: 'pending' } })
      ).body,
    );
    expect(res.results).toEqual([
      { id: t.id, outcome: 'updated', ticket: expect.objectContaining({ status: 'pending' }) },
      { id: missing, outcome: 'not_found', ticket: null },
    ]);
  });

  it('counts tickets per status, mine, unassigned and per saved view; views are permissioned', async () => {
    const owner = await createUser(inst);
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    const a = await createTicket(inst, owner);
    await createTicket(inst, owner, { subject: 'Second' });
    await createTicket(inst, owner, { subject: 'Third', priority: 'urgent' });
    await request(inst.app)
      .post(`${ws(owner)}/tickets/${a.id}/assign`)
      .set(bearer(owner.accessToken))
      .send({ assigneeId: owner.userId });

    // Views: a personal one for the agent, a shared one by the owner; the agent cannot share.
    const personal = await request(inst.app)
      .post(`${ws(agent)}/views`)
      .set(bearer(agent.accessToken))
      .send({ name: 'Urgent', filters: { priority: 'urgent', status: 'open,pending' } });
    expect(personal.status).toBe(201);
    const agentShared = await request(inst.app)
      .post(`${ws(agent)}/views`)
      .set(bearer(agent.accessToken))
      .send({ name: 'Team', scope: 'shared', filters: { assignee: 'none' } });
    expect(agentShared.status).toBe(403);
    const shared = await request(inst.app)
      .post(`${ws(owner)}/views`)
      .set(bearer(owner.accessToken))
      .send({ name: 'Unassigned', scope: 'shared', filters: { assignee: 'none' } });
    expect(shared.status).toBe(201);
    const invalid = await request(inst.app)
      .post(`${ws(owner)}/views`)
      .set(bearer(owner.accessToken))
      .send({ name: 'Bad', filters: { status: 'nonsense' } });
    expect(invalid.status).toBe(400);
    const unknownKey = await request(inst.app)
      .post(`${ws(owner)}/views`)
      .set(bearer(owner.accessToken))
      .send({ name: 'Bad', filters: { cursor: 'abc' } });
    expect(unknownKey.status).toBe(400);

    const agentViews = savedViewListResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(agent)}/views`)
          .set(bearer(agent.accessToken))
      ).body,
    ).views;
    expect(agentViews.map((v) => v.name).sort()).toEqual(['Unassigned', 'Urgent']);
    const ownerViews = savedViewListResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/views`)
          .set(bearer(owner.accessToken))
      ).body,
    ).views;
    expect(ownerViews.map((v) => v.name)).toEqual(['Unassigned']); // not the agent's personal one

    const personalId = savedViewResponseSchema.parse(personal.body).view.id;
    const sharedId = savedViewResponseSchema.parse(shared.body).view.id;
    // The owner cannot see or edit the agent's personal view; the agent cannot edit shared ones.
    expect(
      (
        await request(inst.app)
          .patch(`${ws(owner)}/views/${personalId}`)
          .set(bearer(owner.accessToken))
          .send({ name: 'Mine' })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(inst.app)
          .delete(`${ws(agent)}/views/${sharedId}`)
          .set(bearer(agent.accessToken))
      ).status,
    ).toBe(403);

    const counts = await request(inst.app)
      .get(`${ws(agent)}/ticket-counts`)
      .set(bearer(agent.accessToken));
    expect(counts.status).toBe(200);
    expect(counts.headers['cache-control']).toBe('private, max-age=5');
    expect(ticketCountsResponseSchema.parse(counts.body)).toMatchObject({
      status: { open: 3, pending: 0, resolved: 0, closed: 0 },
      mine: 0,
      unassigned: 2,
      views: { [personalId]: 1, [sharedId]: 2 },
    });
    const ownerCounts = ticketCountsResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/ticket-counts`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(ownerCounts.mine).toBe(1);
    expect(Object.keys(ownerCounts.views)).toEqual([sharedId]);

    const renamed = await request(inst.app)
      .patch(`${ws(agent)}/views/${personalId}`)
      .set(bearer(agent.accessToken))
      .send({ name: 'Hot', position: 3 });
    expect(savedViewResponseSchema.parse(renamed.body).view).toMatchObject({
      name: 'Hot',
      position: 3,
    });
    expect(
      (
        await request(inst.app)
          .delete(`${ws(agent)}/views/${personalId}`)
          .set(bearer(agent.accessToken))
      ).status,
    ).toBe(204);
    // Other workspaces see nothing.
    const other = await createUser(inst);
    expect(
      (
        await request(inst.app)
          .patch(`${ws(other)}/views/${sharedId}`)
          .set(bearer(other.accessToken))
          .send({ name: 'x' })
      ).status,
    ).toBe(404);
  });
});

describe('web team: optimistic bulk updates and thread paging', () => {
  it('bulk with expectedUpdatedAt reports conflicts instead of overwriting newer changes', async () => {
    const owner = await createUser(inst);
    const a = await createTicket(inst, owner);
    const b = await createTicket(inst, owner, { subject: 'Second' });
    // A colleague changes `a` after the client loaded both.
    inst.clock.set(inst.clock.now().getTime() + 1_000);
    await request(inst.app)
      .patch(`${ws(owner)}/tickets/${a.id}`)
      .set(bearer(owner.accessToken))
      .send({ priority: 'urgent' });
    const res = bulkTicketsResponseSchema.parse(
      (
        await request(inst.app)
          .post(`${ws(owner)}/tickets/bulk`)
          .set(bearer(owner.accessToken))
          .send({
            ticketIds: [a.id, b.id],
            action: { type: 'priority', priority: 'low' },
            expectedUpdatedAt: { [a.id]: a.updatedAt, [b.id]: b.updatedAt },
          })
      ).body,
    );
    expect(res.results[0]).toMatchObject({
      id: a.id,
      outcome: 'conflict',
      ticket: { priority: 'urgent' },
    });
    expect(res.results[1]).toMatchObject({
      id: b.id,
      outcome: 'updated',
      ticket: { priority: 'low' },
    });
    const bad = await request(inst.app)
      .post(`${ws(owner)}/tickets/bulk`)
      .set(bearer(owner.accessToken))
      .send({
        ticketIds: [a.id],
        action: { type: 'priority', priority: 'low' },
        expectedUpdatedAt: { [a.id]: 'yesterday' },
      });
    expect(bad.status).toBe(400);
  });

  it('pages a thread backwards with a message cursor (oldest first per page)', async () => {
    const owner = await createUser(inst);
    const t = await createTicket(inst, owner);
    for (let i = 1; i <= 6; i++) {
      inst.clock.set(inst.clock.now().getTime() + 1_000);
      await request(inst.app)
        .post(`${ws(owner)}/tickets/${t.id}/notes`)
        .set(bearer(owner.accessToken))
        .send({ text: `note ${String(i)}` });
    }
    const page = async (q: string) =>
      ticketMessagesResponseSchema.parse(
        (
          await request(inst.app)
            .get(`${ws(owner)}/tickets/${t.id}/messages?${q}`)
            .set(bearer(owner.accessToken))
        ).body,
      );
    const newest = await page('limit=3');
    expect(newest.messages.map((m) => m.text)).toEqual(['note 4', 'note 5', 'note 6']);
    expect(newest.hasMore).toBe(true);
    const older = await page(`limit=3&before=${newest.messages[0]?.id ?? ''}`);
    expect(older.messages.map((m) => m.text)).toEqual(['note 1', 'note 2', 'note 3']);
    const oldest = await page(`limit=3&before=${older.messages[0]?.id ?? ''}`);
    expect(oldest.messages.map((m) => m.text)).toEqual(['The box was crushed.']);
    expect(oldest.hasMore).toBe(false);
    const other = await createTicket(inst, owner, { subject: 'Other' });
    const foreignCursor = await request(inst.app)
      .get(`${ws(owner)}/tickets/${other.id}/messages?before=${newest.messages[0]?.id ?? ''}`)
      .set(bearer(owner.accessToken));
    expect(foreignCursor.status).toBe(404);
  });
});
