/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { demoStatusResponseSchema, DEMO_TTL_MINUTES } from '@resolve/shared';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_AI_CONFIG } from '../../src/config/ai-config.js';
import { createMongoQuotaStore } from '../../src/infra/mongo/quota-store.js';
import { AttachmentStore, ATTACHMENT_BUCKET } from '../../src/infra/storage/attachment-store.js';
import { registerStorageQuota, StorageQuota } from '../../src/infra/storage/storage-quota.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import { demoTokenKey } from '../../src/modules/demo/gate.js';
import { RECORDED_LABEL } from '../../src/modules/demo/recorded.js';
import { enableAi, isTriage, result, triageJson } from '../helpers/ai-harness.js';
import {
  API,
  bearer,
  cookieHeader,
  createUser,
  ORIGIN,
  readOutbox,
  startStores,
  stopStores,
  UA,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { createTicket } from '../helpers/ticketing.js';
import {
  createDemo,
  leftovers,
  purgeAllDemos,
  settle,
  startDemoInstance,
  type DemoInstance,
  type DemoVisitor,
} from '../helpers/demo-harness.js';

/**
 * The live demo (Phase 9): creation and sign-in, the seeded workspace read back through the
 * real routes, isolation, restricted actions, simulated mail, the AI budget with recorded
 * fallback, and complete deletion at expiry (expiry job, final pass and orphan sweep).
 * MySQL schema `resolve_test_demo` + a private Mongo memory replica set.
 */
let stores: Stores;
let inst: DemoInstance;
let real: TestUser;

const mongoDb = () => {
  const db = stores.mongo.connection.db;
  if (!db) throw new Error('mongo not connected');
  return db;
};
const wsPath = (v: { workspaceId: string }) => `${API}/workspaces/${v.workspaceId}`;
const get = (v: DemoVisitor | TestUser, path: string) =>
  request(inst.app)
    .get(`${wsPath(v)}${path}`)
    .set(bearer(v.accessToken));

beforeAll(async () => {
  stores = await startStores();
  inst = startDemoInstance(stores, { limits: { aiCallsPerDemo: 2 } });
  await inst.api.init();
  real = await createUser(inst, { workspaceName: 'Real Desk' });
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('creating a demo', () => {
  let demo: DemoVisitor;

  beforeAll(async () => {
    demo = await createDemo(inst);
  });

  it('signs the visitor in like a login, with cookies that expire with the demo', async () => {
    const expires = Date.parse(demo.expiresAt) - Date.now();
    expect(expires).toBeGreaterThan((DEMO_TTL_MINUTES - 1) * 60_000);
    expect(expires).toBeLessThanOrEqual(DEMO_TTL_MINUTES * 60_000 + 1_000);
    expect(demo.cookies.rt).not.toBe('');
    expect(demo.cookies.csrf).not.toBe('');
    const rt = demo.setCookie.find((c) => c.startsWith('__Secure-rs_rt='));
    const maxAge = Number(/Max-Age=(\d+)/.exec(rt ?? '')?.[1]);
    expect(maxAge).toBeGreaterThan((DEMO_TTL_MINUTES - 1) * 60);
    expect(maxAge).toBeLessThanOrEqual(DEMO_TTL_MINUTES * 60);
    expect(rt).toMatch(/HttpOnly/i);

    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(demo.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.workspaces).toEqual([
      expect.objectContaining({ id: demo.workspaceId, role: 'admin' }),
    ]);
    expect(me.body.lastWorkspaceId).toBe(demo.workspaceId);
    expect(me.body.user.email).toMatch(/@demo\.resolve\.invalid$/);

    // The refresh cookie rotates like any session, and its row never outlives the demo.
    const refreshed = await request(inst.app)
      .post(`${API}/auth/refresh`)
      .set('Origin', ORIGIN)
      .set('User-Agent', UA)
      .set('Cookie', cookieHeader(demo.cookies))
      .set('X-CSRF-Token', demo.cookies.csrf);
    expect(refreshed.status).toBe(200);
    const rows = await runAsSystem('test', () =>
      sql<{
        expires_at: Date;
      }>`SELECT expires_at FROM refresh_tokens WHERE user_id = ${demo.userId} ORDER BY created_at ASC LIMIT 1`.execute(
        stores.db,
      ),
    );
    expect(rows.rows[0]?.expires_at.getTime()).toBeLessThanOrEqual(Date.parse(demo.expiresAt));
  });

  it('seeds tickets, threads, AI work, a public KB, widget, SLA and analytics in under 3 s', async () => {
    const session = await inst.api.demo.sys.byWorkspace(demo.workspaceId);
    expect(session?.status).toBe('active');
    expect(session?.seedMs).toBeLessThan(3_000);

    const list = await get(demo, '/tickets?limit=100');
    expect(list.status).toBe(200);
    const tickets = list.body.tickets as any[];
    expect(tickets).toHaveLength(28);
    for (const s of ['open', 'pending', 'resolved', 'closed'])
      expect(tickets.some((t) => t.status === s)).toBe(true);
    for (const p of ['low', 'normal', 'high', 'urgent'])
      expect(tickets.some((t) => t.priority === p)).toBe(true);
    expect(tickets.some((t) => t.sla.breached)).toBe(true);
    expect(tickets.some((t) => t.sla.nextDueAt && Date.parse(t.sla.nextDueAt) > Date.now())).toBe(
      true,
    );
    expect(new Set(tickets.map((t) => t.channel))).toEqual(new Set(['email', 'widget']));

    // Threads with inbound customer mail and agent replies.
    const withReply = tickets.find((t) => t.status === 'pending');
    const msgs = await get(demo, `/tickets/${withReply.id}/messages`);
    expect(msgs.status).toBe(200);
    const dirs = (msgs.body.messages as any[]).map((m) => m.direction);
    expect(dirs).toContain('in');
    expect(dirs).toContain('out');

    // AI: triage, a cited draft with no held-back sentences, a pending action.
    let drafts = 0;
    let clean = 0;
    let actions = 0;
    let triaged = 0;
    /** Tickets whose AI panel shows a triage result and a proposed draft (the tour's step 3). */
    const tourReady = new Set<string>();
    for (const t of tickets) {
      const ai = await get(demo, `/tickets/${t.id}/ai`);
      expect(ai.status).toBe(200);
      if (ai.body.triage) triaged++;
      if (ai.body.triage && (ai.body.drafts as any[]).some((d) => d.status === 'proposed')) {
        tourReady.add(t.id);
        // The list tells the tour which tickets are worth a lookup (web: tour-ticket.ts).
        expect(t.aiStatus).not.toBeNull();
      }
      for (const d of ai.body.drafts) {
        drafts++;
        expect(d.status).toBe('proposed');
        expect(d.citations.length).toBeGreaterThan(0);
        // The real ground check ran on the fixture text: every sentence is supported by its
        // passage; policy claims citing an unverified article are held back for review.
        for (const i of d.issues) expect(i.reasons).toEqual(['unverified_policy_claim']);
        if (d.issues.length === 0) clean++;
        expect(d.body).toMatch(/\[\d\]/);
      }
      actions += (ai.body.actions as any[]).filter((a) => a.status === 'proposed').length;
    }
    expect(triaged).toBeGreaterThanOrEqual(4);
    expect(drafts).toBeGreaterThanOrEqual(3);
    expect(clean).toBeGreaterThanOrEqual(1);
    expect(drafts - clean).toBeGreaterThanOrEqual(1);
    expect(actions).toBeGreaterThanOrEqual(1);

    // The demo tour (finding F5): the newest inbox row is a chat with no triage and no draft,
    // so "the first ticket" is the wrong one to open; open tickets with both exist further down.
    const inbox = (await get(demo, '/tickets?status=open&limit=50')).body.tickets as any[];
    expect(inbox[0].subject).toBe('Quick question about my order');
    expect(inbox[0].aiStatus).toBeNull();
    expect(tourReady.has(inbox[0].id)).toBe(false);
    expect(inbox.filter((t) => tourReady.has(t.id)).length).toBeGreaterThanOrEqual(3);

    // AI-first widget chat (ADR-0019): one resolved by the AI, two handed over, with turn logs.
    // "AI handovers" (`ai=handed_over`) lists only the handover nobody has picked up yet; the
    // other one already has an assignee and an agent reply (re-review L-5).
    const byAi = async (f: string) =>
      ((await get(demo, `/tickets?ai=${f}&limit=100`)).body.tickets as any[]).map((t) => t.id);
    const [resolvedByAi, needsPerson] = [await byAi('resolved'), await byAi('handed_over')];
    expect(resolvedByAi).toHaveLength(1);
    expect(needsPerson).toHaveLength(1);
    const resolvedChat = (await get(demo, `/tickets/${resolvedByAi[0]}/ai`)).body.chat;
    expect(resolvedChat).toMatchObject({ state: 'ai_resolved', resolvedBy: 'visitor_confirmed' });
    expect(resolvedChat.turnLog).toHaveLength(1);
    expect(resolvedChat.turnLog[0]).toMatchObject({ decision: 'answered', feedback: 'helpful' });
    const handedOver = ((await get(demo, '/tickets?limit=100')).body.tickets as any[]).filter(
      (t) => t.aiChat?.state === 'handed_over',
    );
    expect(handedOver).toHaveLength(2);
    const reasons = await Promise.all(
      handedOver.map(
        async (t) => (await get(demo, `/tickets/${t.id}/ai`)).body.chat.handover.reason,
      ),
    );
    expect(reasons.sort()).toEqual(['customer_requested', 'no_kb_match']);
    const picked = handedOver.find((t) => !needsPerson.includes(t.id));
    expect(picked.assigneeId ?? picked.firstResponseAt).toBeTruthy();
    const thread = (await get(demo, `/tickets/${resolvedByAi[0]}/messages`)).body.messages as any[];
    const answer = thread.find((m) => m.chat?.kind === 'answer');
    expect(answer.chat.citations).toHaveLength(2);
    expect(thread.filter((m) => m.chat?.kind === 'intro')).toHaveLength(1);

    const docs = await get(demo, '/kb/documents?limit=50');
    expect(docs.status).toBe(200);
    expect(docs.body.documents).toHaveLength(10);
    for (const d of docs.body.documents) {
      expect(d.status).toBe('published');
      expect(d.visibility).toBe('public');
    }
    const search = await get(demo, '/kb/search?q=return%20an%20item%20for%20a%20refund');
    expect(search.status).toBe(200);
    expect(search.body.results.length).toBeGreaterThan(0);

    const widget = await get(demo, '/widget');
    expect(widget.body.enabled).toBe(true);
    expect(widget.body.allowedOrigins).toEqual([ORIGIN]);
    const sla = await get(demo, '/sla-policies');
    expect(sla.body.policies).toHaveLength(4);
    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10);
    const days = await get(demo, `/analytics/days?from=${from}&to=${today}`);
    expect(days.status).toBe(200);
    expect(days.body.days.length).toBeGreaterThanOrEqual(30);

    const status = await request(inst.app).get(`${API}/demo/session`).set(bearer(demo.accessToken));
    expect(status.status).toBe(200);
    expect(demoStatusResponseSchema.parse(status.body).workspaceId).toBe(demo.workspaceId);
    const notDemo = await request(inst.app)
      .get(`${API}/demo/session`)
      .set(bearer(real.accessToken));
    expect(notDemo.status).toBe(404);
  });

  it('approving the seeded cited draft sends a simulated reply, never an email', async () => {
    const tickets = (await get(demo, '/tickets?limit=100')).body.tickets as any[];
    let target: { ticket: any; draft: any } | null = null;
    for (const t of tickets) {
      const ai = await get(demo, `/tickets/${t.id}/ai`);
      const d = (ai.body.drafts as any[]).find((x) => x.status === 'proposed');
      if (d && t.channel === 'email' && d.issues.length === 0) {
        target = { ticket: t, draft: d };
        break;
      }
    }
    expect(target).not.toBeNull();
    const { ticket, draft } = target as { ticket: any; draft: any };
    const approve = await request(inst.app)
      .post(`${wsPath(demo)}/tickets/${ticket.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(demo.accessToken))
      .send({ acknowledgedIssues: [] });
    expect(approve.status, approve.text).toBe(200);
    await settle(inst);

    expect(readOutbox(inst.outbox).filter((m) => m.to === ticket.customer.email)).toEqual([]);
    const msgs = (await get(demo, `/tickets/${ticket.id}/messages`)).body.messages as any[];
    const sent = msgs.filter((m) => m.direction === 'out').at(-1);
    expect(sent.delivery.status).toBe('sent');
    expect(
      msgs.some(
        (m) => m.direction === 'internal' && (m.text as string).includes('was not emailed'),
      ),
    ).toBe(true);
    const status = await request(inst.app).get(`${API}/demo/session`).set(bearer(demo.accessToken));
    expect(status.body.simulatedEmails).toEqual([
      expect.objectContaining({
        to: ticket.customer.email,
        kind: 'ticket_reply',
        ticketId: ticket.id,
      }),
    ]);
  });

  it('a plain agent reply is simulated too, and the audit trail records it', async () => {
    const tickets = (await get(demo, '/tickets?limit=100&status=open')).body.tickets as any[];
    const email = tickets.find((t) => t.channel === 'email');
    const reply = await request(inst.app)
      .post(`${wsPath(demo)}/tickets/${email.id}/replies`)
      .set(bearer(demo.accessToken))
      .send({ text: 'Thanks, we are on it.' });
    expect(reply.status).toBe(201);
    await settle(inst);
    expect(readOutbox(inst.outbox).filter((m) => m.to === email.customer.email)).toEqual([]);
    const audit = await get(demo, '/audit-logs?action=demo.mail_simulated');
    expect(audit.body.entries.length).toBeGreaterThanOrEqual(2);
  });
});

describe('isolation', () => {
  it('demo and real workspaces cannot see each other', async () => {
    const a = await createDemo(inst);
    const b = await createDemo(inst);
    expect(a.workspaceId).not.toBe(b.workspaceId);
    expect((await get({ ...b, accessToken: a.accessToken }, '/tickets')).status).toBe(404);
    expect((await get({ ...real, accessToken: a.accessToken }, '/tickets')).status).toBe(404);
    expect((await get({ ...a, accessToken: real.accessToken }, '/tickets')).status).toBe(404);
    // A's seeded ticket ids are not reachable through B's workspace either.
    const aTicket = (await get(a, '/tickets?limit=1')).body.tickets[0].id as string;
    expect((await get(b, `/tickets/${aTicket}`)).status).toBe(404);
    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(b.accessToken));
    expect(me.body.workspaces.map((w: any) => w.id)).toEqual([b.workspaceId]);
    // Anonymous callers still get 401 on a demo workspace route.
    expect((await request(inst.app).get(`${wsPath(a)}/tickets`)).status).toBe(401);
  });
});

describe('restricted actions', () => {
  let demo: DemoVisitor;
  beforeAll(async () => {
    demo = await createDemo(inst);
  });

  const expectRestricted = (res: request.Response) => {
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe('DEMO_RESTRICTED');
  };

  it('no invites, API keys, channels, webhooks, tool endpoints or AI provider changes', async () => {
    const send = (method: 'post' | 'put' | 'patch', path: string, body: object) =>
      request(inst.app)
        [method](`${wsPath(demo)}${path}`)
        .set(bearer(demo.accessToken))
        .send(body);
    expectRestricted(
      await send('post', '/invites', { email: 'friend@example.com', role: 'agent' }),
    );
    expectRestricted(await send('post', '/api-keys', { name: 'k', scopes: ['tickets.read'] }));
    expectRestricted(await send('post', '/channels', { type: 'email', name: 'Support' }));
    expectRestricted(
      await send('post', '/webhooks', {
        url: 'https://hooks.example.com/x',
        events: ['ticket.created'],
      }),
    );
    expectRestricted(
      await send('put', '/ai/tools/get-order-status', {
        endpointUrl: 'https://shop.example.com/orders',
        enabled: true,
      }),
    );
    expectRestricted(await send('patch', '/ai/settings', { geminiOptIn: true }));
    expectRestricted(await send('patch', '', { name: 'Mine now' }));
    expectRestricted(await send('patch', '/widget', { allowedOrigins: ['https://evil.example'] }));
    const greeting = await send('patch', '/widget', { greeting: 'Hello from the demo' });
    expect(greeting.status).toBe(200);

    expectRestricted(
      await request(inst.app)
        .post(`${API}/workspaces`)
        .set(bearer(demo.accessToken))
        .send({ name: 'Another' }),
    );
    expectRestricted(
      await request(inst.app)
        .post(`${API}/auth/password/change`)
        .set(bearer(demo.accessToken))
        .send({ currentPassword: 'x'.repeat(12), newPassword: 'a much longer passphrase 42' }),
    );
    const audit = await get(demo, '/audit-logs?action=demo.action_blocked');
    expect(audit.body.entries.length).toBeGreaterThanOrEqual(9);

    // Real workspaces are untouched by the demo rules.
    const invite = await request(inst.app)
      .post(`${wsPath(real)}/invites`)
      .set(bearer(real.accessToken))
      .send({ email: 'teammate.real@example.com', role: 'agent' });
    expect(invite.status).toBe(201);
  });

  it('audits a refused operation once per demo, however often it is retried (D-2)', async () => {
    const fresh = await createDemo(inst);
    const createKey = () =>
      request(inst.app)
        .post(`${wsPath(fresh)}/api-keys`)
        .set(bearer(fresh.accessToken))
        .send({ name: 'k', scopes: ['tickets.read'] });
    // Parallel retries race for the first-seen marker; sequential ones find it set.
    for (const res of await Promise.all([createKey(), createKey(), createKey()])) {
      expectRestricted(res);
    }
    for (let i = 0; i < 5; i++) expectRestricted(await createKey());
    const blocked = async () => {
      await settle(inst);
      const res = await get(fresh, '/audit-logs?action=demo.action_blocked&limit=100');
      expect(res.status).toBe(200);
      return (res.body.entries as any[]).map((e) => e.targetId as string);
    };
    expect(await blocked()).toEqual(['createApiKey']);
    // Another refused operation gets its own (single) row.
    for (let i = 0; i < 3; i++) {
      expectRestricted(
        await request(inst.app)
          .post(`${wsPath(fresh)}/invites`)
          .set(bearer(fresh.accessToken))
          .send({ email: 'friend@example.com', role: 'agent' }),
      );
    }
    expect((await blocked()).sort()).toEqual(['createApiKey', 'createInvite']);
    // The markers live on the demo's session record, which is deleted with the demo.
    const session = await inst.api.demo.sys.byWorkspace(fresh.workspaceId);
    expect(session?.blockedOps.sort()).toEqual(['createApiKey', 'createInvite']);
  });

  it('outbound HTTP is refused inside a demo scope and allowed elsewhere', async () => {
    const calls: string[] = [];
    const inner = {
      request: (r: { url: string }) => {
        calls.push(r.url);
        return Promise.resolve({ status: 200, headers: {}, body: Buffer.alloc(0) });
      },
      assertPublic: (u: string) => Promise.resolve(new URL(u)),
    } as any;
    const guarded = inst.api.demo.gate.guardHttp(inner);
    await expect(
      runInTenant({ workspaceId: toWorkspaceId(demo.workspaceId) }, () =>
        guarded.request({ method: 'POST', url: 'https://hooks.example.com/x' }),
      ),
    ).rejects.toThrow(/never call external URLs/);
    await runInTenant({ workspaceId: toWorkspaceId(real.workspaceId) }, () =>
      guarded.request({ method: 'POST', url: 'https://hooks.example.com/y' }),
    );
    expect(calls).toEqual(['https://hooks.example.com/y']);
  });
});

describe('AI budget', () => {
  const DAY_MS = 86_400_000;
  const quotas = () => createMongoQuotaStore(stores.mongo.connection);
  /** The demo token pool today (the demo gate counts on the instance's manual clock). */
  const pool = () => quotas().peek(demoTokenKey('groq'), DAY_MS, inst.clock.now().getTime());
  /** Every AI token counter (`ai:tokens:*`: platform total, shares, slices, busy pool). */
  const tokenCounters = async () =>
    Object.fromEntries(
      (
        await mongoDb()
          .collection('quota_counters')
          .find({ _id: { $regex: '^ai:tokens:' } } as any)
          .toArray()
      ).map((q) => [String(q._id), Number(q['count'])]),
    );
  const triage = async (demo: DemoVisitor, ticketId: string) => {
    const res = await request(inst.app)
      .post(`${wsPath(demo)}/tickets/${ticketId}/ai/triage`)
      .set(bearer(demo.accessToken));
    expect(res.status).toBe(202);
    await settle(inst);
  };
  /** Seeded tickets without a triage yet. */
  const untriaged = async (demo: DemoVisitor) => {
    const tickets = (await get(demo, '/tickets?limit=100')).body.tickets as any[];
    const plain: any[] = [];
    for (const t of tickets) {
      const ai = await get(demo, `/tickets/${t.id}/ai`);
      if (!ai.body.triage) plain.push(t);
    }
    return plain;
  };

  it('spends the small live budget, then serves labelled recorded responses', async () => {
    const demo = await createDemo(inst);
    await settle(inst);
    inst.groq.reset();
    inst.groq.fallback = (req) => result(isTriage(req) ? triageJson() : '{}');
    const plain = await untriaged(demo);
    expect(inst.api.ai.chain.configured).toContain('groq');
    const countersBefore = await tokenCounters();
    const poolBefore = await pool();
    for (const t of plain.slice(0, 2)) await triage(demo, t.id);
    expect(inst.groq.calls('triage')).toBe(2);
    // Live demo calls draw on the demo token pool, settled to what the provider reported
    // (120 + 40 tokens per scripted answer), and on no counter tenants are checked against (D-1).
    const poolAfterLive = await pool();
    expect(poolAfterLive - poolBefore).toBe(2 * 160);
    for (const t of plain.slice(2, 4)) await triage(demo, t.id);
    expect(inst.groq.calls('triage')).toBe(2);
    // Recorded answers cost nothing: neither the pool nor any `ai:tokens:*` counter moved.
    expect(await pool()).toBe(poolAfterLive);
    expect(await tokenCounters()).toEqual(countersBefore);
    const summaries: string[] = [];
    for (const t of plain.slice(0, 4)) {
      const ai = await get(demo, `/tickets/${t.id}/ai`);
      summaries.push(ai.body.triage?.summary ?? '');
    }
    expect(summaries.filter((s) => s.includes(RECORDED_LABEL))).toHaveLength(2);
    const status = await request(inst.app).get(`${API}/demo/session`).set(bearer(demo.accessToken));
    expect(status.body.ai).toEqual({ liveCallsLeft: 0, recordedResponses: 2 });
    // The demo never touched a tenant share or the busy pool: only its own and the platform total.
    const quotaIds = await mongoDb()
      .collection('quota_counters')
      .find({ _id: { $regex: '^ai:provider:' } } as any)
      .toArray();
    expect(
      quotaIds.map((q) => String(q._id)).filter((id) => id.includes(demo.workspaceId)),
    ).toEqual([]);
    expect(quotaIds.map((q) => String(q._id)).some((id) => id.includes(':busy'))).toBe(false);
    const exhausted = await get(demo, '/audit-logs?action=demo.ai_budget_exhausted');
    expect(exhausted.body.entries).toHaveLength(1);
  });

  it('an empty demo token pool serves recorded answers while tenant AI keeps working (D-1)', async () => {
    const demo = await createDemo(inst);
    const tenant = await createUser(inst, { workspaceName: 'Tenant With AI' });
    await enableAi(inst, tenant);
    await settle(inst);
    inst.groq.reset();
    inst.groq.fallback = (req) => result(isTriage(req) ? triageJson() : '{}');
    const plain = await untriaged(demo);
    const limit = Math.floor(
      (DEFAULT_AI_CONFIG.dailyTokenBudgets?.groq ?? 0) * inst.api.demo.gate.limits.aiTokenShare,
    );
    expect(limit).toBe(18_000);
    const at = () => inst.clock.now().getTime();
    let filled = 0;
    try {
      // One live call fits the pool.
      await triage(demo, plain[0].id);
      expect(inst.groq.calls('triage')).toBe(1);
      // The rest of today's pool is used by other demos: fewer tokens left than any triage needs.
      filled = limit - (await pool()) - 10;
      await quotas().add(demoTokenKey('groq'), DAY_MS, filled, at());
      const full = await pool();
      const countersBefore = await tokenCounters();
      await triage(demo, plain[1].id);
      // Refused by the pool: no provider call, a labelled recorded triage, nothing charged, and the
      // demo's live call was given back (it may still be used once the pool has room).
      expect(inst.groq.calls('triage')).toBe(1);
      const ai = await get(demo, `/tickets/${plain[1].id}/ai`);
      expect(ai.body.triage?.summary).toContain(RECORDED_LABEL);
      expect(await pool()).toBe(full);
      expect(await tokenCounters()).toEqual(countersBefore);
      const status = await request(inst.app)
        .get(`${API}/demo/session`)
        .set(bearer(demo.accessToken));
      expect(status.body.ai).toEqual({ liveCallsLeft: 1, recordedResponses: 1 });

      // A tenant's ticket is still triaged live, on the tenants' token budget.
      await createTicket(inst, tenant);
      await settle(inst);
      expect(inst.groq.calls('triage')).toBe(2);
      const after = await tokenCounters();
      const platform = Object.keys(after).find((k) => /^ai:tokens:groq@\d+$/.test(k)) ?? '';
      expect(after[platform]).toBe((countersBefore[platform] ?? 0) + 160);
      expect(
        Object.keys(after).some((k) => k.startsWith(`ai:tokens:groq:${tenant.workspaceId}@`)),
      ).toBe(true);
      expect(await pool()).toBe(full);
    } finally {
      // Later suites start from the pool this test found.
      await quotas().give(demoTokenKey('groq'), DAY_MS, filled, at());
    }
  });
});

describe('containment cannot be routed around (release security RS-H1)', () => {
  let demo: DemoVisitor;
  beforeAll(async () => {
    demo = await createDemo(inst);
  });

  it('path variants (case, trailing or double slash, encoding) never reach a refused route', async () => {
    const ws = demo.workspaceId;
    const variants: [string, string, object][] = [
      ['post', `${API}/workspaces/${ws}/api-keys`, { name: 'k', scopes: ['tickets.read'] }],
      ['post', `${API}/Workspaces/${ws}/api-keys`, { name: 'k', scopes: ['tickets.read'] }],
      ['post', `${API}/workspaces/${ws}/API-KEYS`, { name: 'k', scopes: ['tickets.read'] }],
      ['post', `${API}/workspaces/${ws}/api-keys/`, { name: 'k', scopes: ['tickets.read'] }],
      ['post', `${API}/workspaces/${ws}//api-keys`, { name: 'k', scopes: ['tickets.read'] }],
      ['post', `/API/V1/workspaces/${ws}/api-keys`, { name: 'k', scopes: ['tickets.read'] }],
      ['post', `${API}/workspaces/${ws}/%61pi-keys`, { name: 'k', scopes: ['tickets.read'] }],
      ['post', `${API}/Workspaces/${ws}/invites`, { email: 'outsider@example.com', role: 'agent' }],
      [
        'post',
        `${API}/workspaces/${ws}/Invites/`,
        { email: 'outsider@example.com', role: 'agent' },
      ],
      ['post', `${API}/Workspaces`, { name: 'Escaped' }],
      ['post', `${API}/workspaces/`, { name: 'Escaped' }],
      ['post', `${API}/workspaces`, { name: 'Escaped' }],
      ['patch', `${API}/Workspaces/${ws}/widget`, { allowedOrigins: ['https://evil.example'] }],
    ];
    for (const [method, path, body] of variants) {
      const res = await (request(inst.app) as any)
        [method](path)
        .set(bearer(demo.accessToken))
        .send(body);
      expect([403, 404], `${method} ${path}`).toContain(res.status);
      if (res.status === 403) expect(res.body.error.reason).toBe('DEMO_RESTRICTED');
    }
    // Nothing was created, and no mail left for the outsider.
    expect((await get(demo, '/api-keys')).body.apiKeys).toEqual([]);
    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(demo.accessToken));
    expect(me.body.workspaces.map((w: any) => w.id)).toEqual([demo.workspaceId]);
    expect(readOutbox(inst.outbox).some((m) => m.to === 'outsider@example.com')).toBe(false);
  });

  it('the write budget follows the route, not its spelling', async () => {
    const before = (await inst.api.demo.sys.byWorkspace(demo.workspaceId))?.writes ?? 0;
    await request(inst.app)
      .post(`${wsPath(demo)}/views`)
      .set(bearer(demo.accessToken))
      .send({ name: 'Mine', scope: 'personal', filters: {} });
    await request(inst.app)
      .post(`${API}/Workspaces/${demo.workspaceId}/views`)
      .set(bearer(demo.accessToken))
      .send({ name: 'Mine', scope: 'personal', filters: {} });
    const after = (await inst.api.demo.sys.byWorkspace(demo.workspaceId))?.writes ?? 0;
    expect(after - before).toBe(1); // the mixed-case request matched no route at all
  });

  it('the notification centre works in a demo, and marking read spends no write budget', async () => {
    const t = (await get(demo, '/tickets?limit=1')).body.tickets[0];
    // Something the visitor did not cause (an SLA breach, a customer message) notifies them.
    const fanned = await runInTenant({ workspaceId: toWorkspaceId(demo.workspaceId) }, () =>
      inst.api.notifications.service.fanout(demo.workspaceId, {
        kind: 'sla_breached',
        ticketId: t.id,
        seq: 990_001,
        at: inst.clock.now().toISOString(),
        actorType: 'system',
        actorId: null,
        preview: null,
        slaKind: 'first_response',
        handoverReason: null,
        assigneeId: null,
      }),
    );
    // The seeded teammates are members too; the visitor gets exactly one.
    expect(fanned).toBeGreaterThanOrEqual(1);
    const list = await get(demo, '/notifications');
    expect(list.status).toBe(200);
    expect(list.body.unreadCount).toBe(1);
    const before = (await inst.api.demo.sys.byWorkspace(demo.workspaceId))?.writes ?? 0;
    const id = String(list.body.notifications[0].id);
    const one = await request(inst.app)
      .post(`${wsPath(demo)}/notifications/${id}/read`)
      .set(bearer(demo.accessToken));
    expect(one.status).toBe(200);
    const ticketRead = await request(inst.app)
      .post(`${wsPath(demo)}/notifications/tickets/${String(t.id)}/read`)
      .set(bearer(demo.accessToken));
    expect(ticketRead.status).toBe(200);
    const all = await request(inst.app)
      .post(`${wsPath(demo)}/notifications/read-all`)
      .set(bearer(demo.accessToken));
    expect(all.status).toBe(200);
    expect((await inst.api.demo.sys.byWorkspace(demo.workspaceId))?.writes ?? 0).toBe(before);
    // Still only the visitor's own workspace.
    const foreign = await request(inst.app)
      .get(`${wsPath(real)}/notifications`)
      .set(bearer(demo.accessToken));
    expect(foreign.status).toBe(404);
  });

  it('caps the size of each change', async () => {
    const t = (await get(demo, '/tickets?limit=1')).body.tickets[0];
    const big = await request(inst.app)
      .post(`${wsPath(demo)}/tickets/${t.id}/notes`)
      .set(bearer(demo.accessToken))
      .send({ text: 'x'.repeat(40_000) });
    expect(big.status).toBe(413);
  });

  it('mail from a demo scope or a demo account never reaches the transport, even without a workspace id', async () => {
    const sent: string[] = [];
    const mailer = inst.api.demo.gate.wrapMailer({
      send: (m) => {
        sent.push(m.to);
        return Promise.resolve();
      },
    });
    const invite = {
      to: 'outsider@example.com',
      subject: 'Join',
      text: 'x',
      html: 'x',
      tag: 'invite' as const,
    };
    await runInTenant({ workspaceId: toWorkspaceId(demo.workspaceId) }, () => mailer.send(invite));
    await runInTenant({ workspaceId: toWorkspaceId(real.workspaceId), userId: demo.userId }, () =>
      mailer.send(invite),
    );
    await mailer.send({ ...invite, senderUserId: demo.userId });
    expect(sent).toEqual([]);
    await runInTenant({ workspaceId: toWorkspaceId(real.workspaceId), userId: real.userId }, () =>
      mailer.send(invite),
    );
    expect(sent).toEqual(['outsider@example.com']);
  });

  it('the purge takes every workspace a demo account belongs to and revokes keys it created', async () => {
    const victim = await createDemo(inst);
    const session = await inst.api.demo.sys.byWorkspace(victim.workspaceId);
    const userIds = session?.userIds ?? [];
    // As if a demo account had escaped: a workspace of its own and a key in a real workspace.
    const escaped = await inst.api.services.workspaces.create(
      {
        userId: victim.userId,
        sessionId: 'x',
        emailVerified: true,
        meta: { ip: null, userAgent: null },
      },
      { name: 'Escaped desk' },
    );
    const keyId = '01JDZ8Q6V3C2M4X7Y9B0N1P2KK';
    await runAsSystem('test', () =>
      sql`INSERT INTO api_keys (id, workspace_id, kind, name, prefix, key_hash, scopes, allowed_origins, created_by, created_at)
          VALUES (${keyId}, ${real.workspaceId}, 'server', 'escaped', 'rs_sk_test', ${Buffer.alloc(32, 9)},
                  '["tickets.read"]', '[]', ${victim.userId}, NOW(3))`.execute(stores.db),
    );
    await inst.api.demo.service.purge(session?._id ?? '', 'test', { final: true });
    const rows = await runAsSystem('test', () =>
      sql<{
        n: string | number;
      }>`SELECT COUNT(*) AS n FROM workspaces WHERE id = ${escaped.workspace.id}`.execute(
        stores.db,
      ),
    );
    expect(Number(rows.rows[0]?.n ?? '0')).toBe(0);
    const key = await runAsSystem('test', () =>
      sql<{ revoked_at: Date | null }>`SELECT revoked_at FROM api_keys WHERE id = ${keyId}`.execute(
        stores.db,
      ),
    );
    expect(key.rows[0]?.revoked_at).not.toBeNull();
    const after = await leftovers(stores, { workspaceId: escaped.workspace.id, userIds });
    expect(Object.keys(after.mongo).filter((c) => c !== 'system_events')).toEqual([]);
    expect(Object.keys(after.mysql).filter((t) => t !== 'audit_logs')).toEqual([]);
  });
});

describe('expiry', () => {
  it('deletes every trace at the TTL (MySQL, Mongo, vectors, sessions) and frees the slot', async () => {
    const demo = await createDemo(inst);
    const session = await inst.api.demo.sys.byWorkspace(demo.workspaceId);
    const userIds = session?.userIds ?? [];
    expect(userIds).toHaveLength(3);
    // Some activity first: a reply (simulated mail), a KB article (embeddings), a search.
    const t = (await get(demo, '/tickets?limit=1&status=open')).body.tickets[0];
    await request(inst.app)
      .post(`${wsPath(demo)}/tickets/${t.id}/replies`)
      .set(bearer(demo.accessToken))
      .send({ text: 'Looking into it now.' });
    const article = await request(inst.app)
      .post(`${wsPath(demo)}/kb/documents`)
      .set(bearer(demo.accessToken))
      .send({ title: 'Gift cards', body: 'Gift cards never expire.', status: 'published' });
    expect(article.status).toBe(201);
    await get(demo, '/kb/search?q=gift%20cards');
    // A widget attachment from a visitor of the demo's widget (enabled for the app origin),
    // stored and charged through the real upload path (D-3). The demo storage tier refuses file
    // content; a storage quota that does not know the demo plan stands in for any way a file
    // could still get there, so the file, its chunks and both ledgers must go with the purge.
    const visitor = await request(inst.app)
      .post(`${API}/widget/sessions`)
      .set('Origin', ORIGIN)
      .send({ key: (await get(demo, '/widget')).body.publicKey });
    expect(visitor.status).toBe(201);
    const original = inst.api.storage?.quota ?? null;
    registerStorageQuota(
      stores.mongo.connection,
      new StorageQuota({
        connection: stores.mongo.connection,
        profile: () =>
          Promise.resolve({
            plan: 'free',
            verifiedOwner: true,
            ownerUserId: session?.ownerUserId ?? null,
          }),
      }),
    );
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(1_500, 0x41),
    ]);
    let upload: request.Response;
    try {
      upload = await request(inst.app)
        .post(`${API}/widget/attachments`)
        .set('Authorization', `Bearer ${String(visitor.body.token)}`)
        .set('Origin', ORIGIN)
        .attach('file', png, { filename: 'error.png', contentType: 'image/png' });
    } finally {
      registerStorageQuota(stores.mongo.connection, original);
    }
    expect(upload.status, upload.text).toBe(201);
    const files = await mongoDb()
      .collection(`${ATTACHMENT_BUCKET}.files`)
      .find({ 'metadata.workspaceId': demo.workspaceId })
      .toArray();
    expect(files).toHaveLength(1);
    const chunks = () =>
      mongoDb()
        .collection(`${ATTACHMENT_BUCKET}.chunks`)
        .countDocuments({ files_id: { $in: files.map((f) => f._id) } });
    expect(await chunks()).toBeGreaterThan(0);
    expect(await new AttachmentStore(stores.mongo.connection).budgetUsed(demo.workspaceId)).toBe(
      png.length,
    );
    expect(
      await mongoDb()
        .collection('storage_usage')
        .countDocuments({ _id: demo.workspaceId } as any),
    ).toBe(1);
    await settle(inst);
    expect(inst.api.kb.index.has(demo.workspaceId)).toBe(true);
    const before = await leftovers(stores, { workspaceId: demo.workspaceId, userIds });
    expect(Object.keys(before.mongo).length).toBeGreaterThan(10);
    // The KB article charged the owner's daily embedding slice: a counter naming the account.
    expect(before.mongo['kb_platform_usage']).toBeGreaterThan(0);
    // The demo team's notification feeds (ADR-0024) go with the rest.
    expect(before.mongo['notifications']).toBeGreaterThan(0);

    // Past the TTL the guard answers 404 at once, before any purge ran.
    inst.clock.advance(DEMO_TTL_MINUTES * 60_000 + 1_000);
    expect((await get(demo, '/tickets')).status).toBe(404);
    await settle(inst);
    const tombstone = await inst.api.demo.sys.find(session?._id ?? '');
    expect(tombstone?.status).toBe('purged');
    expect(tombstone?.slot).toBeNull();
    inst.clock.advance(inst.api.demo.gate.limits.finalPassDelayMs + 1_000);
    await settle(inst);
    expect(await inst.api.demo.sys.find(session?._id ?? '')).toBeNull();

    const after = await leftovers(stores, { workspaceId: demo.workspaceId, userIds });
    // Only the cluster-wide invalidation signals (TTL 1 day) may still name the ids; the
    // append-only audit log is the documented exception and is checked separately.
    expect(Object.keys(after.mongo).filter((c) => c !== 'system_events')).toEqual([]);
    expect(Object.keys(after.mysql).filter((t) => t !== 'audit_logs')).toEqual([]);
    // The scan above finds the file and both ledgers by the workspace id; chunks name their file.
    expect(await chunks()).toBe(0);
    expect(inst.api.kb.index.has(demo.workspaceId)).toBe(false);
    const trail = await runAsSystem('test', () =>
      sql<{
        action: string;
      }>`SELECT action FROM audit_logs WHERE workspace_id = ${demo.workspaceId}`.execute(stores.db),
    );
    const actions = trail.rows.map((r) => r.action);
    expect(actions).toContain('demo.session_created');
    expect(actions).toContain('demo.session_deleted');

    // The session is dead everywhere: access token, refresh cookie.
    expect(
      (await request(inst.app).get(`${API}/auth/me`).set(bearer(demo.accessToken))).status,
    ).toBe(401);
    const refresh = await request(inst.app)
      .post(`${API}/auth/refresh`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader(demo.cookies))
      .set('X-CSRF-Token', demo.cookies.csrf);
    expect(refresh.status).toBe(401);
    expect(readOutbox(inst.outbox).some((m) => m.to === t.customer.email)).toBe(false);
  });

  it('the sweeper purges orphans: a demo whose registry entry was lost, and a stuck provisioning', async () => {
    const demo = await createDemo(inst);
    const session = await inst.api.demo.sys.byWorkspace(demo.workspaceId);
    const userIds = session?.userIds ?? [];
    await inst.api.demo.sys.remove(session?._id ?? ''); // as if the registry write was lost
    inst.api.demo.gate.forget({ demoWorkspaceId: demo.workspaceId, userIds });
    const stuckId = '01JDZ8Q6V3C2M4X7Y9B0N1P2R3';
    await inst.api.demo.sys.sessions.create([
      {
        _id: stuckId,
        slot: null,
        status: 'provisioning',
        clientKey: 'x',
        createdAt: new Date(inst.clock.now().getTime() - 10 * 60_000),
        expiresAt: new Date(inst.clock.now().getTime() + 50 * 60_000),
      },
    ]);
    const swept = await inst.api.demo.service.sweep();
    expect(swept.orphans).toBeGreaterThanOrEqual(1);
    expect(swept.purged).toBeGreaterThanOrEqual(1);
    const after = await leftovers(stores, { workspaceId: demo.workspaceId, userIds });
    expect(Object.keys(after.mongo).filter((c) => c !== 'system_events')).toEqual([]);
    expect(Object.keys(after.mysql).filter((t) => t !== 'audit_logs')).toEqual([]);
    // Stuck provisioning: purged (slot free), its tombstone waits for the final pass.
    expect(await inst.api.demo.sys.find(stuckId)).toMatchObject({ status: 'purged', slot: null });
  });
});

/**
 * The expiry job and the sweeper both act on a stale view of the session (the job's `find`, the
 * sweeper's `due` snapshot). Whichever runs second must not turn its stale "expired" view into
 * an immediate removal: the tombstone has to survive until the final pass, which is what catches
 * writes that raced the first pass (CI flake on 19388e8: the registry entry vanished at expiry).
 */
describe('expiry job and sweeper racing on the same session', () => {
  const sys = () => inst.api.demo.sys;
  const service = () => inst.api.demo.service;

  /** A demo already past its TTL whose own expiry job is not due yet (the runner stays out). */
  async function expiredDemo() {
    await purgeAllDemos(inst);
    await settle(inst);
    const demo = await createDemo(inst);
    const session = await sys().byWorkspace(demo.workspaceId);
    if (!session) throw new Error('no session');
    await sys().update(session._id, { expiresAt: new Date(inst.clock.now().getTime() - 1_000) });
    return { demo, id: session._id, userIds: session.userIds };
  }

  /** A write that raced the first pass, then the final pass after the delay removes everything. */
  async function finalPassCleansUp(demo: DemoVisitor, id: string, userIds: readonly string[]) {
    await mongoDb().collection('demo_mail').insertOne({
      workspaceId: demo.workspaceId,
      to: 'late@example.test',
      subject: 'raced the first pass',
      kind: 'other',
      createdAt: inst.clock.now(),
    });
    inst.clock.advance(inst.api.demo.gate.limits.finalPassDelayMs + 1_000);
    await settle(inst);
    expect(await sys().find(id)).toBeNull();
    const after = await leftovers(stores, { workspaceId: demo.workspaceId, userIds });
    expect(Object.keys(after.mongo).filter((c) => c !== 'system_events')).toEqual([]);
    expect(Object.keys(after.mysql).filter((t) => t !== 'audit_logs')).toEqual([]);
  }

  it('the sweeper acting on a snapshot taken before the expiry job ran keeps the tombstone', async () => {
    const { demo, id, userIds } = await expiredDemo();
    const due = sys().due.bind(sys());
    // The snapshot is taken, then the expiry job completes its first pass before the sweeper
    // gets to the session.
    sys().due = async (...args: Parameters<typeof due>) => {
      const snapshot = await due(...args);
      expect(snapshot.expired.map((s) => s._id)).toContain(id);
      await service().expire(id);
      return snapshot;
    };
    try {
      expect((await service().sweep()).purged).toBe(0);
    } finally {
      sys().due = due;
    }
    expect(await sys().find(id)).toMatchObject({ status: 'purged', slot: null });
    await finalPassCleansUp(demo, id, userIds);
  });

  it('the expiry job acting on a read taken before the sweeper ran keeps the tombstone', async () => {
    const { demo, id, userIds } = await expiredDemo();
    const find = sys().find.bind(sys());
    let raced = false;
    // The job reads the session (still active, expired), then the sweeper purges it first.
    sys().find = async (sessionId: string) => {
      const doc = await find(sessionId);
      if (!raced && sessionId === id) {
        raced = true;
        sys().find = find;
        expect((await service().sweep()).purged).toBe(1);
      }
      return doc;
    };
    try {
      await service().expire(id);
    } finally {
      sys().find = find;
    }
    expect(raced).toBe(true);
    expect(await sys().find(id)).toMatchObject({ status: 'purged', slot: null });
    await finalPassCleansUp(demo, id, userIds);
  });

  it('a second first-pass purge before the final pass is due claims nothing', async () => {
    const { demo, id, userIds } = await expiredDemo();
    expect(await service().purge(id, 'expired')).toBe(true);
    const tombstone = await sys().find(id);
    expect(await service().purge(id, 'expired')).toBe(false);
    // Not claimed at all: no lease, no attempt counted, still a tombstone.
    expect(await sys().find(id)).toEqual(tombstone);
    await finalPassCleansUp(demo, id, userIds);
  });

  // Not a regression test for the stale-view race (it also passed before that fix, as the
  // interleaving is left to the scheduler): it guards the single-claim property of the lease.
  it('only one of two concurrent purges of the same session does the first pass', async () => {
    const { demo, id, userIds } = await expiredDemo();
    const results = await Promise.all([
      service().purge(id, 'expired'),
      service().purge(id, 'expired'),
      service()
        .sweep()
        .then((r) => r.purged === 1),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await sys().find(id)).toMatchObject({ status: 'purged', slot: null });
    await finalPassCleansUp(demo, id, userIds);
  });

  it('a purger whose lease expired cannot end or release the lease of the purge that took over', async () => {
    const { id } = await expiredDemo();
    const leaseMs = 2 * 60_000;
    const t0 = inst.clock.now();
    const first = await sys().claimPurge(id, t0, leaseMs, null);
    const firstLease = first?.purgeLockedUntil;
    if (!firstLease) throw new Error('first claim failed');
    // The first purger stalls past its lease; a second one claims the session.
    const later = new Date(firstLease.getTime() + 1_000);
    const second = await sys().claimPurge(id, later, leaseMs, null);
    const secondLease = second?.purgeLockedUntil;
    if (!secondLease) throw new Error('second claim failed');
    expect(secondLease.getTime()).toBeGreaterThan(firstLease.getTime());

    // The first purger wakes up: neither its end nor its failure path touches the new lease.
    expect(await sys().markPurged(id, firstLease, later)).toBe(false);
    await sys().releaseLease(id, firstLease, 'stale purger');
    expect(await sys().find(id)).toMatchObject({
      status: 'deleting',
      purgedAt: null,
      purgeLockedUntil: secondLease,
      lastError: null,
    });
    // A third purge is still kept out by the second one's lease.
    expect(await sys().claimPurge(id, later, leaseMs, null)).toBeNull();
    // The owner ends its purge normally.
    expect(await sys().markPurged(id, secondLease, later)).toBe(true);
    expect(await sys().find(id)).toMatchObject({ status: 'purged', purgeLockedUntil: null });
    await service().purge(id, 'test', { final: true });
    expect(await sys().find(id)).toBeNull();
  });

  it('the final-pass window starts when the wipe ends, not when the purge was claimed', async () => {
    const { demo, id, userIds } = await expiredDemo();
    const repo = inst.api.demo.repo;
    const purgeMongo = repo.purgeMongo.bind(repo);
    // A slow wipe: a minute passes while the workspace is being deleted.
    repo.purgeMongo = async (workspaceId: string) => {
      inst.clock.advance(60_000);
      await purgeMongo(workspaceId);
    };
    const claimedAt = inst.clock.now().getTime();
    try {
      expect(await service().purge(id, 'expired')).toBe(true);
    } finally {
      repo.purgeMongo = purgeMongo;
    }
    const wipedAt = inst.clock.now().getTime();
    expect(wipedAt - claimedAt).toBeGreaterThanOrEqual(60_000);
    expect((await sys().find(id))?.purgedAt?.getTime()).toBe(wipedAt);
    const job = await runAsSystem('test: final pass job', () =>
      inst.api.ticketing.queue.model.findOne({ idempotencyKey: `demo.final:${id}` }).lean(),
    );
    expect(job?.runAt.getTime()).toBe(wipedAt + inst.api.demo.gate.limits.finalPassDelayMs);
    await finalPassCleansUp(demo, id, userIds);
  });
});

describe('idempotent seeding', () => {
  it('re-running the seed of a session adds nothing', async () => {
    const demo = await createDemo(inst);
    const session = await inst.api.demo.sys.byWorkspace(demo.workspaceId);
    const count = async () => {
      const db = mongoDb();
      const out: Record<string, number> = {};
      for (const c of [
        'tickets',
        'messages',
        'kb_documents',
        'kb_chunks',
        'ai_drafts',
        'analytics_days',
      ])
        out[c] = await db.collection(c).countDocuments({ workspaceId: demo.workspaceId });
      return out;
    };
    await settle(inst);
    const first = await count();
    const members = {
      owner: session?.ownerUserId ?? '',
      agent: session?.userIds[1] ?? '',
      visitor: session?.visitorUserId ?? '',
    };
    await inst.api.demo.service.seed(
      session?._id ?? '',
      demo.workspaceId,
      members,
      { ip: null, userAgent: null },
      session?.createdAt ?? new Date(),
    );
    expect(await count()).toEqual(first);
    expect(first['tickets']).toBe(28);
  });
});
