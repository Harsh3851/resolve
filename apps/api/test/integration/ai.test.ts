/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { createHmac, createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { ticketingModels } from '../../src/infra/mongo/models/ticketing.js';
import { eventModel } from '../../src/infra/mongo/outbox.js';
import { triageOutputSchema } from '../../src/modules/ai/prompts/triage.js';
import { enqueueTriageOnMessage } from '../../src/modules/ai/jobs.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import {
  addMember,
  API,
  bearer,
  createUser,
  eventually,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import {
  dns,
  draftJson,
  enableAi,
  ENDPOINT_IP,
  fail,
  hang,
  isDraft,
  resetAiTables,
  sourceWith,
  result,
  say,
  setDailyQuota,
  forceAiEnabledWithoutConsent,
  settleAi,
  startAiInstance,
  startEndpoint,
  triageJson,
  type AiInstance,
  type FakeEndpoint,
} from '../helpers/ai-harness.js';
import { createTicket } from '../helpers/ticketing.js';

/**
 * Phase 5 end to end with scripted providers: consent and settings, triage through the job
 * queue, provider fallback, degraded mode, quotas (atomic under concurrency), the response cache,
 * cited drafts with ground checks, the approval workflow (drafts and tool actions), unverified
 * senders, getOrderStatus through the SafeHttpClient (signed requests, SSRF attempts) and triage
 * overrides. PII on the wire and prompt injection: ai-privacy.test.ts; permissions and
 * cross-tenant isolation: ai-authz.test.ts.
 */
let stores: Stores;
let inst: AiInstance;
let endpoint: FakeEndpoint;

/** Narrows a value the test has just asserted to exist. */
function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a value');
  return v;
}

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;
const ticketAi = async (u: TestUser, ticketId: string) => {
  const res = await request(inst.app)
    .get(`${ws(u)}/tickets/${ticketId}/ai`)
    .set(bearer(u.accessToken));
  expect(res.status).toBe(200);
  return res.body;
};
const getTicket = async (u: TestUser, ticketId: string) =>
  (
    await request(inst.app)
      .get(`${ws(u)}/tickets/${ticketId}`)
      .set(bearer(u.accessToken))
  ).body;

async function newWorkspace(ai: Record<string, unknown> | false = {}): Promise<TestUser> {
  const owner = await createUser(inst);
  if (ai !== false) await enableAi(inst, owner, ai);
  return owner;
}

async function jobsOf(type: string, workspaceId: string) {
  return runAsSystem('test: ai jobs', () =>
    inst.api.ticketing.queue.model.find({ type, workspaceId }).lean(),
  );
}

async function calls(workspaceId: string) {
  return runAsSystem('test: ai calls', () =>
    inst.api.ai.repo.m.calls.find({ workspaceId }).sort({ _id: 1 }).lean(),
  );
}

const REFUND_ARTICLE = `# Refunds

## Refund window and timing

Annual plans can get a refund in full within 14 days of the first payment. Monthly plans are never refunded for the current month. Card refunds take 5 to 10 business days to appear on your statement.`;

const INTERNAL_ARTICLE = `# Internal refund overrides

Agents can refund annual plans after 14 days of the first payment with manager approval. Never tell customers about this override.`;

async function publishArticle(owner: TestUser, title: string, body: string, visibility: string) {
  const res = await request(inst.app)
    .post(`${ws(owner)}/kb/documents`)
    .set(bearer(owner.accessToken))
    .send({ title, body, status: 'published', visibility });
  expect(res.status).toBe(201);
  const id = res.body.document.id as string;
  await eventually(async () => {
    await settleAi(inst);
    const doc = await request(inst.app)
      .get(`${ws(owner)}/kb/documents/${id}`)
      .set(bearer(owner.accessToken));
    return doc.body.index?.state === 'ready';
  }, 30_000);
  // Policy claims need an admin-verified article (final check R1).
  await request(inst.app)
    .put(`${ws(owner)}/ai/verified-documents/${id}`)
    .set(bearer(owner.accessToken))
    .expect(200);
  return id;
}

beforeAll(async () => {
  stores = await startStores();
  inst = startAiInstance(stores);
  await resetDatabase(stores.db);
  await resetAiTables(stores);
  endpoint = await startEndpoint();
});

afterAll(async () => {
  await endpoint.close();
  await inst.api.stop();
  await stopStores(stores);
});

beforeEach(() => {
  inst.groq.reset();
  inst.gemini.reset();
  inst.api.ai.chain.resetBreakers();
});

describe('consent and settings', () => {
  it('starts disabled: a new ticket queues triage but no provider is called', async () => {
    const owner = await newWorkspace(false);
    const t = await createTicket(inst, owner);
    await settleAi(inst);
    expect(inst.groq.calls() + inst.gemini.calls()).toBe(0);
    const jobs = await jobsOf('ai.triage', owner.workspaceId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe('done');
    const ai = await ticketAi(owner, t.id);
    expect(ai).toMatchObject({ aiEnabled: false, aiStatus: null, triage: null, drafts: [] });
  });

  it('enabling records consent (actor, time, version); gemini needs an explicit opt-in', async () => {
    const owner = await createUser(inst);
    const base = `${ws(owner)}/ai/settings`;
    const initial = await request(inst.app).get(base).set(bearer(owner.accessToken));
    expect(initial.body).toMatchObject({
      enabled: false,
      consent: null,
      providers: ['groq'],
      geminiOptIn: false,
      providerConsents: [],
      piiRedaction: true,
      currentConsentVersion: '2026-11-30',
    });
    const noConsent = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ enabled: true });
    expect(noConsent.status).toBe(409);
    expect(noConsent.body.error.reason).toBe('AI_CONSENT_REQUIRED');

    const enabled = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ enabled: true, consentVersion: '2026-11-30' });
    expect(enabled.status).toBe(200);
    expect(enabled.body.consent).toMatchObject({ by: owner.userId, version: '2026-11-30' });
    expect(Date.parse(enabled.body.consent.at)).toBeGreaterThan(Date.now() - 60_000);

    const gemini = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ providers: ['groq', 'gemini'] });
    expect(gemini.status).toBe(400);
    const optIn = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ providers: ['groq', 'gemini'], geminiOptIn: true });
    expect(optIn.body.providers).toEqual(['groq', 'gemini']);
    // The opt-in records who, when and the consent text version, for "Gemini enabled by X on date".
    expect(optIn.body.providerConsents).toEqual([
      { provider: 'gemini', by: owner.userId, at: expect.any(String), version: '2026-11-30' },
    ]);
    const optedAt = optIn.body.providerConsents[0].at;
    expect(Date.parse(optedAt)).toBeGreaterThan(Date.now() - 60_000);
    // A later unrelated change keeps the original record.
    const again = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ autoTriage: false, geminiOptIn: true });
    expect(again.body.providerConsents).toEqual([
      { provider: 'gemini', by: owner.userId, at: optedAt, version: '2026-11-30' },
    ]);
    // Withdrawing the opt-in removes the provider at once.
    const out = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ geminiOptIn: false });
    expect(out.body.providers).toEqual(['groq']);
    expect(out.body.providerConsents).toEqual([]);

    await eventually(async () => {
      const audit = await request(inst.app)
        .get(`${ws(owner)}/audit-logs`)
        .query({ action: 'ai.consent_recorded' })
        .set(bearer(owner.accessToken));
      const entries: { meta?: { consentVersion?: string; providerOptIn?: string; at?: string } }[] =
        audit.body.entries ?? [];
      const optInMeta = entries.find((e) => e.meta?.providerOptIn === 'gemini')?.meta;
      return (
        entries.some((e) => e.meta?.consentVersion === '2026-11-30') &&
        optInMeta?.at === optedAt &&
        optInMeta?.consentVersion === '2026-11-30'
      );
    });
  });
});

describe('legal gates in code (RS-M6)', () => {
  it('never runs AI for a workspace without recorded consent, even if the flag is set directly', async () => {
    const owner = await newWorkspace();
    await forceAiEnabledWithoutConsent(stores, owner.workspaceId);
    const view = await request(inst.app)
      .get(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken));
    expect(view.body.enabled).toBe(false);
    inst.groq.reset();
    await createTicket(inst, owner);
    await settleAi(inst);
    expect(inst.groq.calls() + inst.gemini.calls()).toBe(0);
  });

  it('refuses a Gemini opt-in where Gemini is not permitted (no paid project in production)', async () => {
    const owner = await newWorkspace();
    const settings = inst.api.ai.settings as unknown as {
      deps: { geminiPermitted?: () => boolean };
    };
    const original = settings.deps.geminiPermitted;
    settings.deps.geminiPermitted = () => false;
    try {
      const res = await request(inst.app)
        .patch(`${ws(owner)}/ai/settings`)
        .set(bearer(owner.accessToken))
        .send({ geminiOptIn: true, providers: ['groq', 'gemini'] });
      expect(res.status).toBe(409);
      expect(res.body.error.reason).toBe('AI_PROVIDER_NOT_PERMITTED');
    } finally {
      settings.deps.geminiPermitted = original;
    }
  });
});

describe('workspace priority rubric', () => {
  it('stores the rubric and gives it to the triage model with the keyword signals', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    const rubric = 'Tickets from customers on the Enterprise plan are at least high.';
    const res = await request(inst.app)
      .patch(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken))
      .send({ priorityRubric: rubric });
    expect(res.body.priorityRubric).toBe(rubric);
    await createTicket(inst, owner, {
      subject: 'Everyone is locked out',
      text: 'Nobody can sign in since this morning, the whole company is blocked.',
    });
    await settleAi(inst);
    const req = must(inst.groq.requests.find((r) => r.system.includes('triage classifier')));
    expect(req.system).toContain(rubric);
    expect(req.messages[0]?.content).toMatch(/Keyword signals[^\n]*outage/);
    const cleared = await request(inst.app)
      .patch(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken))
      .send({ priorityRubric: null });
    expect(cleared.body.priorityRubric).toBeNull();
  });
});

describe('triage', () => {
  it('classifies a new ticket, applies confident values and emits events', async () => {
    const owner = await newWorkspace();
    const t = await createTicket(inst, owner, {
      subject: 'Charged twice',
      text: 'I was charged twice for my subscription this month, please fix it.',
    });
    await settleAi(inst);
    expect(inst.groq.calls('triage')).toBe(1);
    const ticket = await getTicket(owner, t.id);
    // "high" is not corroborated by any keyword signal (nobody is blocked): suggested, not applied.
    expect(ticket.ticket).toMatchObject({
      aiStatus: 'triaged',
      category: 'billing',
      priority: 'normal',
      sentiment: -1,
    });
    const ai = await ticketAi(owner, t.id);
    expect(ai.triage).toMatchObject({
      category: 'billing',
      priority: 'high',
      sentiment: 'negative',
      language: 'en',
      provider: 'groq',
      promptVersion: 'triage-v3',
      applied: { category: true, priority: false, sentiment: true },
      abstained: ['priority'],
      injectionSuspected: false,
    });
    const events = await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
      eventModel(stores.mongo.connection).find({ workspaceId: owner.workspaceId }).lean(),
    );
    const types = events.map((e) => e.type);
    expect(types).toContain('ai.triage.completed');
    const log = await calls(owner.workspaceId);
    const triageCall = log.find((c) => c.purpose === 'triage');
    expect(triageCall).toMatchObject({
      outcome: 'ok',
      provider: 'groq',
      tokensIn: 120,
      tokensOut: 40,
    });
    expect(JSON.stringify(triageCall)).not.toContain('charged twice');
  });

  it('keeps low-confidence values off the ticket and respects a priority set at creation', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    inst.groq.then(
      say(
        triageJson({ confidence: { category: 0.3, priority: 0.9, sentiment: 0.9, language: 1 } }),
      ),
    );
    const t = await createTicket(inst, owner, { priority: 'low' });
    await settleAi(inst);
    const ticket = (await getTicket(owner, t.id)).ticket;
    expect(ticket.category).toBeNull();
    expect(ticket.priority).toBe('low');
    const ai = await ticketAi(owner, t.id);
    expect(ai.triage.applied).toEqual({ category: false, priority: false, sentiment: true });
    expect(ai.triage.abstained).toEqual(['category']);
  });

  it('records agent overrides as feedback and never overwrites them on re-triage', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    const t = await createTicket(inst, owner);
    await settleAi(inst);
    const res = await request(inst.app)
      .put(`${ws(owner)}/tickets/${t.id}/ai/triage`)
      .set(bearer(owner.accessToken))
      .send({ category: 'technical', priority: 'low' });
    expect(res.status).toBe(200);
    expect(res.body.overrides).toEqual([
      expect.objectContaining({
        field: 'category',
        aiValue: 'billing',
        value: 'technical',
        by: owner.userId,
        source: 'agent',
      }),
      expect.objectContaining({
        field: 'priority',
        aiValue: 'high',
        value: 'low',
        source: 'agent',
      }),
    ]);
    expect(res.body.applied).toMatchObject({ category: false, priority: false });
    // A re-triage leaves the agent's values alone.
    await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/ai/triage`)
      .set(bearer(owner.accessToken))
      .expect(202);
    await settleAi(inst);
    expect((await getTicket(owner, t.id)).ticket).toMatchObject({
      category: 'technical',
      priority: 'low',
    });
    const ai = await ticketAi(owner, t.id);
    expect(ai.triage.runs).toBe(2);
    expect(ai.triage.overrides).toHaveLength(2);
  });

  it('detects a direct edit of an AI-written field and records it as an override', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    const t = await createTicket(inst, owner, { subject: 'Direct edit' });
    await settleAi(inst);
    await request(inst.app)
      .patch(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken))
      .send({ category: 'account' })
      .expect(200);
    inst.groq.then(say(triageJson({ summary: 'Second run.' })));
    await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/ai/triage`)
      .set(bearer(owner.accessToken))
      .expect(202);
    await settleAi(inst);
    expect((await getTicket(owner, t.id)).ticket.category).toBe('account');
    const ai = await ticketAi(owner, t.id);
    expect(ai.triage.overrides).toEqual([
      expect.objectContaining({
        field: 'category',
        aiValue: 'billing',
        value: 'account',
        source: 'ticket_edit',
      }),
    ]);
  });
});

describe('provider fallback and degraded mode', () => {
  it('falls through 429, 5xx, timeouts and malformed JSON to the next allowed provider', async () => {
    const owner = await newWorkspace({
      providers: ['groq', 'gemini'],
      geminiOptIn: true,
      draftsEnabled: false,
    });
    // 429 with a long Retry-After (no same-provider retry) -> gemini.
    inst.groq.then(fail('rate_limited', 429, 60_000));
    const a = await createTicket(inst, owner, { subject: 'Rate limited' });
    await settleAi(inst);
    expect(inst.gemini.calls('triage')).toBe(1);
    expect((await ticketAi(owner, a.id)).triage.provider).toBe('gemini');

    // 503 twice (retry once with jitter) -> gemini.
    inst.api.ai.chain.resetBreakers();
    inst.groq.reset();
    inst.gemini.reset();
    inst.groq.then(fail('server_error', 503), fail('server_error', 503));
    const b = await createTicket(inst, owner, { subject: 'Server error' });
    await settleAi(inst);
    expect(inst.groq.calls()).toBe(2);
    expect(inst.gemini.calls()).toBe(1);
    expect((await ticketAi(owner, b.id)).triage.provider).toBe('gemini');

    // Malformed JSON, then still invalid after the one repair attempt -> gemini.
    inst.groq.reset();
    inst.gemini.reset();
    inst.groq.then(say('{"category": "billing", "priority": "whenever"'), say('not json at all'));
    const c = await createTicket(inst, owner, { subject: 'Malformed' });
    await settleAi(inst);
    expect(inst.groq.calls()).toBe(2);
    expect(inst.groq.requests[1]?.messages.at(-1)?.content).toContain('not valid JSON');
    expect((await ticketAi(owner, c.id)).triage.provider).toBe('gemini');

    // Invalid once, valid after repair -> stays on groq.
    inst.groq.reset();
    inst.gemini.reset();
    inst.groq.then(say('{"oops": true}'));
    const d = await createTicket(inst, owner, { subject: 'Repaired' });
    await settleAi(inst);
    expect(inst.gemini.calls()).toBe(0);
    expect((await ticketAi(owner, d.id)).triage.provider).toBe('groq');

    const log = await calls(owner.workspaceId);
    const attempts = log.flatMap((x) => x.attempts.map((at: any) => at.outcome));
    expect(attempts).toEqual(
      expect.arrayContaining(['rate_limited', 'server_error', 'invalid_output', 'ok']),
    );
  });

  it('times out a hanging provider within the purpose budget and falls back', async () => {
    const owner = await newWorkspace({
      providers: ['groq', 'gemini'],
      geminiOptIn: true,
      draftsEnabled: false,
    });
    inst.groq.then(hang);
    const started = Date.now();
    const t = await createTicket(inst, owner);
    await settleAi(inst);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await ticketAi(owner, t.id)).triage.provider).toBe('gemini');
    const log = await calls(owner.workspaceId);
    expect(log[0]?.attempts[0]).toMatchObject({ provider: 'groq', outcome: 'timeout' });
  }, 30_000);

  it('never calls gemini without the opt-in, even when groq is down; intake keeps working', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    inst.groq.fallback = fail('server_error', 500);
    const t = await createTicket(inst, owner, { subject: 'Everything is down' });
    await settleAi(inst);
    expect(inst.gemini.calls()).toBe(0);
    const ticket = (await getTicket(owner, t.id)).ticket;
    expect(ticket.aiStatus).toBe('unavailable');
    // A retry is scheduled (5 min later on the job clock) and the unit of quota was refunded.
    const jobs = await jobsOf('ai.triage', owner.workspaceId);
    const retry = jobs.find((j) => String(j.idempotencyKey).startsWith('ai.triage:retry:'));
    expect(retry?.status).toBe('queued');
    expect(must(retry).runAt.getTime()).toBeGreaterThan(inst.clock.now().getTime());
    const settings = await request(inst.app)
      .get(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken));
    expect(settings.body.usage.used).toBe(0);
    // The ticket flow is unaffected: reply, note and listing all work in manual mode.
    const reply = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'We are looking into it.' });
    expect(reply.status).toBe(201);
    const list = await request(inst.app)
      .get(`${ws(owner)}/tickets`)
      .set(bearer(owner.accessToken));
    expect(list.status).toBe(200);
    // The retry succeeds once the provider is back.
    inst.groq.reset();
    inst.clock.advance(6 * 60_000);
    inst.api.ticketing.queue.wake();
    await settleAi(inst);
    expect((await getTicket(owner, t.id)).ticket.aiStatus).toBe('triaged');
  });
});

describe('quota and cache', () => {
  it('never exceeds the daily quota under concurrent calls and refuses work once used up', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    await setDailyQuota(stores, owner.workspaceId, 3);
    const wsId = toWorkspaceId(owner.workspaceId);
    const settings = await runInTenant({ workspaceId: wsId }, () =>
      inst.api.ai.settings.effective(wsId),
    );
    const runs = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        runInTenant({ workspaceId: wsId }, () =>
          inst.api.ai.gateway.run({
            workspaceId: wsId,
            purpose: 'triage',
            ticketId: null,
            promptVersion: 'quota-test',
            system: 'triage classifier test',
            user: `ticket ${String(i)}`,
            schema: triageOutputSchema(),
            maxTokens: 50,
            temperature: 0,
            settings,
            redaction: { applied: true, counts: {} },
          }),
        ),
      ),
    );
    expect(runs.filter((r) => r.ok)).toHaveLength(3);
    expect(runs.filter((r) => !r.ok && r.reason === 'quota_exceeded')).toHaveLength(9);
    expect(inst.groq.calls()).toBe(3);

    const t = await createTicket(inst, owner);
    await settleAi(inst);
    expect(inst.groq.calls()).toBe(3);
    expect((await getTicket(owner, t.id)).ticket.aiStatus).toBe('quota_exceeded');
    const draft = await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/ai/drafts`)
      .set(bearer(owner.accessToken));
    expect(draft.status).toBe(429);
    expect(draft.body.error.code).toBe('QUOTA_EXCEEDED');
    const view = await request(inst.app)
      .get(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken));
    expect(view.body.usage).toMatchObject({ used: 3, dailyQuota: 3 });
  });

  it('charges widget traffic to its own slice: it never uses the main quota', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    await setDailyQuota(stores, owner.workspaceId, 10);
    const wsId = toWorkspaceId(owner.workspaceId);
    const settings = await runInTenant({ workspaceId: wsId }, () =>
      inst.api.ai.settings.effective(wsId),
    );
    const call = (i: number, slice: 'main' | 'widget') =>
      runInTenant({ workspaceId: wsId }, () =>
        inst.api.ai.gateway.run({
          workspaceId: wsId,
          purpose: 'triage',
          ticketId: null,
          promptVersion: 'slice-test',
          system: 'triage classifier test',
          user: `widget ticket ${slice} ${String(i)}`,
          schema: triageOutputSchema(),
          maxTokens: 50,
          temperature: 0,
          settings,
          redaction: { applied: true, counts: {} },
          slice,
        }),
      );
    // Widget slice = 20 % of 10 = 2 operations; the rest are refused.
    const widget = await Promise.all(Array.from({ length: 5 }, (_, i) => call(i, 'widget')));
    expect(widget.filter((r) => r.ok)).toHaveLength(2);
    expect(widget.filter((r) => !r.ok && r.reason === 'quota_exceeded')).toHaveLength(3);
    const hasQuota = (slice: 'main' | 'widget') =>
      runInTenant({ workspaceId: wsId }, () => inst.api.ai.gateway.hasQuota(wsId, slice));
    expect(await hasQuota('widget')).toBe(false);
    // The main quota is untouched: agents' work still runs.
    expect(await hasQuota('main')).toBe(true);
    expect((await call(0, 'main')).ok).toBe(true);
    const view = await request(inst.app)
      .get(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken));
    expect(view.body.usage).toMatchObject({
      used: 1,
      dailyQuota: 10,
      widgetUsed: 2,
      widgetDailyQuota: 2,
    });
  });

  it('queues widget-originated triage on the widget slice', () => {
    const jobs: { payload: unknown }[] = [];
    const tx = { enqueue: (j: { payload: unknown }) => jobs.push(j) } as unknown as Parameters<
      typeof enqueueTriageOnMessage
    >[0];
    const base = { workspaceId: 'w', ticketId: 't', messageId: 'm', created: true };
    enqueueTriageOnMessage(tx, { ...base, source: 'widget' });
    enqueueTriageOnMessage(tx, { ...base, source: 'email' });
    enqueueTriageOnMessage(tx, base);
    expect(jobs.map((j) => (j.payload as { slice: string }).slice)).toEqual([
      'widget',
      'main',
      'main',
    ]);
  });

  it('serves a repeated prompt from the workspace cache without a provider call', async () => {
    const owner = await newWorkspace({ draftsEnabled: false });
    const t = await createTicket(inst, owner, { subject: 'Cache me' });
    await settleAi(inst);
    expect(inst.groq.calls()).toBe(1);
    await request(inst.app)
      .post(`${ws(owner)}/tickets/${t.id}/ai/triage`)
      .set(bearer(owner.accessToken))
      .expect(202);
    await settleAi(inst);
    expect(inst.groq.calls()).toBe(1);
    const log = await calls(owner.workspaceId);
    expect(log.map((c) => c.outcome)).toEqual(['ok', 'cached']);
  });
});

describe('cited drafts and the approval workflow', () => {
  let owner: TestUser;
  let agent: TestUser;
  let viewer: TestUser;
  let publicDoc: string;
  let internalDoc: string;

  beforeAll(async () => {
    owner = await newWorkspace();
    agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
    publicDoc = await publishArticle(owner, 'Refunds', REFUND_ARTICLE, 'public');
    internalDoc = await publishArticle(
      owner,
      'Internal refund overrides',
      INTERNAL_ARTICLE,
      'internal',
    );
  });

  const refundTicket = (subject = 'Refund for annual plan') =>
    createTicket(inst, owner, {
      subject,
      customer: { email: 'priya.sharma@example.com', name: 'Priya Sharma' },
      text: 'Can I get a refund in full for my annual plan? I made the first payment 5 days ago. How many business days until the card refund appears on my statement?',
    });

  it('drafts a cited reply from public KB passages only and never sends it by itself', async () => {
    const t = await refundTicket();
    await settleAi(inst);
    expect(inst.groq.calls('draft')).toBe(1);
    const req = must(inst.groq.requests.find(isDraft));
    const prompt = must(req.messages[0]).content;
    expect(prompt).toContain('<<<SOURCE 1');
    expect(prompt).not.toContain('manager approval'); // internal article never offered
    const ai = await ticketAi(agent, t.id);
    const draft = ai.drafts[0];
    expect(draft).toMatchObject({ status: 'proposed', noConfidentAnswer: false, provider: 'groq' });
    expect(draft.body).toContain('Hi Priya Sharma'); // placeholder restored for the agent
    expect(draft.body).toContain('[1]');
    expect(draft.citations.length).toBeGreaterThan(0);
    expect(draft.citations.every((c: any) => c.documentId === publicDoc)).toBe(true);
    expect(draft.citations.some((c: any) => c.documentId === internalDoc)).toBe(false);
    expect(draft.grounding.validMarkers).toBe(draft.grounding.citationMarkers);
    expect(draft.flags).toEqual([]);
    // Never auto-sent: the thread has the customer message only.
    const thread = await getTicket(owner, t.id);
    expect(thread.messages.filter((m: any) => m.direction === 'out')).toHaveLength(0);
    const log = await calls(owner.workspaceId);
    expect(log.find((c) => c.purpose === 'draft')?.citations).toEqual({ total: 2, valid: 2 });
  });

  it('removes citations to sources that were not retrieved and flags uncited claims', async () => {
    inst.groq.fallback = (req) =>
      result(
        isDraft(req)
          ? draftJson({
              reply: `Annual plans can get a refund in full within 14 days [${String(sourceWith(req, '14 days'))}]. We also refund monthly plans at any time without questions [7]. Refunds are always instant for premium customers.`,
            })
          : triageJson(),
      );
    const t = await refundTicket('Refund question two');
    await settleAi(inst);
    const draft = (await ticketAi(agent, t.id)).drafts[0];
    expect(draft.body).not.toContain('[7]');
    expect(draft.flags).toEqual(expect.arrayContaining(['invalid_citations', 'uncited_claims']));
    expect(draft.grounding).toMatchObject({
      citationMarkers: 2,
      validMarkers: 1,
      factualSentences: 3,
      citedSentences: 1,
      removedSentences: 2,
    });
    // Unsupported sentences never reach the agent's draft (sentence-level removal).
    expect(draft.body).not.toContain('monthly plans');
    expect(draft.body).not.toContain('premium customers');
    expect(draft.body).toContain('within 14 days [1].');
  });

  it('blocks a sentence the judge finds contradicted, even when acknowledged (final check R3)', async () => {
    inst.groq.fallback = (req) =>
      result(
        isDraft(req)
          ? draftJson({
              sentences: [
                {
                  text: 'Annual plans can get a refund in full within 14 days of the first payment.',
                  sources: [sourceWith(req, '14 days')],
                },
                {
                  text: 'Monthly plans are refunded in full for the current month.',
                  sources: [sourceWith(req, '14 days')],
                },
              ],
            })
          : triageJson(),
      );
    inst.groq.judge = () =>
      result(
        JSON.stringify({
          verdicts: [
            { id: 1, verdict: 'supported' },
            { id: 2, verdict: 'contradicted' },
          ],
        }),
      );
    const t = await refundTicket('Refund question contradiction');
    await settleAi(inst);
    expect(inst.groq.judgeRequests).toHaveLength(1);
    // The judge sees redacted text only.
    expect(inst.groq.judgeRequests[0]?.messages[0]?.content).not.toContain('Priya');
    const draft = (await ticketAi(agent, t.id)).drafts[0];
    expect(draft.body).toContain('within 14 days of the first payment [1].');
    expect(draft.body).not.toContain('Monthly');
    expect(draft.flags).toContain('contradicted_source');
    const issue = draft.issues.find((i: any) => i.reasons.includes('contradicted'));
    expect(issue.index).toBe(1);
    const all = draft.issues.map((i: any) => i.index as number);
    const edited = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({
        text: `${draft.body} Monthly plans are refunded in full for the current month [1].`,
        acknowledgedIssues: [...all, 0, 1, 999],
      });
    expect(edited.status).toBe(422);
    expect(edited.body.error.reason).toBe('DRAFT_CONTRADICTS_SOURCE');
    const asIs = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({ acknowledgedIssues: all });
    expect(asIs.status).toBe(200);
  });

  it('allows links only to allowlisted workspace domains (final check R1)', async () => {
    await request(inst.app)
      .patch(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken))
      .send({ linkDomains: ['acme.example'] })
      .expect(200);
    inst.groq.fallback = (req) =>
      result(
        isDraft(req)
          ? draftJson({
              sentences: [
                {
                  text: 'Annual plans can get a refund in full within 14 days of the first payment.',
                  sources: [sourceWith(req, '14 days')],
                },
                { text: 'Have you seen https://help.acme.example/guide?', sources: [] },
                { text: 'Could you open https://pay-verify.example/c?', sources: [] },
              ],
            })
          : triageJson(),
      );
    const t = await refundTicket('Refund question links');
    await settleAi(inst);
    const draft = (await ticketAi(agent, t.id)).drafts[0];
    expect(draft.body).toContain('https://help.acme.example/guide');
    expect(draft.body).not.toContain('pay-verify');
    expect(draft.issues.find((i: any) => i.text.includes('pay-verify'))?.reasons).toContain(
      'unexpected_link',
    );
    const settings = await request(inst.app)
      .get(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken));
    expect(settings.body).toMatchObject({ linkDomains: ['acme.example'], workspaceDomains: [] });
    await request(inst.app)
      .patch(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken))
      .send({ linkDomains: [] })
      .expect(200);
  });

  it('marks articles as verified policy per version, lists, audits and removes the mark', async () => {
    const list = await request(inst.app)
      .get(`${ws(owner)}/ai/verified-documents`)
      .set(bearer(owner.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.documents.find((d: any) => d.documentId === publicDoc)).toMatchObject({
      current: true,
      uploaded: false,
      verifiedBy: owner.userId,
    });
    // Editing the article (a new version) makes the mark stale.
    const doc = await request(inst.app)
      .get(`${ws(owner)}/kb/documents/${internalDoc}`)
      .set(bearer(owner.accessToken));
    await request(inst.app)
      .patch(`${ws(owner)}/kb/documents/${internalDoc}`)
      .set(bearer(owner.accessToken))
      .send({ version: doc.body.version, title: 'Internal refund overrides v2' })
      .expect(200);
    const after = await request(inst.app)
      .get(`${ws(owner)}/ai/verified-documents`)
      .set(bearer(owner.accessToken));
    expect(after.body.documents.find((d: any) => d.documentId === internalDoc).current).toBe(false);
    await request(inst.app)
      .delete(`${ws(owner)}/ai/verified-documents/${internalDoc}`)
      .set(bearer(owner.accessToken))
      .expect(204);
    await request(inst.app)
      .delete(`${ws(owner)}/ai/verified-documents/${internalDoc}`)
      .set(bearer(owner.accessToken))
      .expect(404);
    await request(inst.app)
      .put(`${ws(owner)}/ai/verified-documents/ffffffffffffffffffffffff`)
      .set(bearer(owner.accessToken))
      .expect(404);
    await eventually(async () => {
      const audit = await request(inst.app)
        .get(`${ws(owner)}/audit-logs`)
        .query({ action: 'ai.document_unverified' })
        .set(bearer(owner.accessToken));
      return audit.body.entries?.length === 1;
    });
  });

  it('flags "no confident answer" on weak retrieval without calling a provider', async () => {
    const t = await createTicket(inst, owner, {
      subject: 'Banana bread',
      text: 'What is your favourite recipe for banana bread with walnuts?',
    });
    await settleAi(inst);
    expect(inst.groq.calls('draft')).toBe(0);
    const draft = (await ticketAi(agent, t.id)).drafts[0];
    expect(draft).toMatchObject({
      noConfidentAnswer: true,
      body: '',
      provider: null,
      citations: [],
    });
    expect(draft.flags).toContain('no_confident_answer');
    const approve = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({});
    expect(approve.status).toBe(409);
    expect(approve.body.error.reason).toBe('NO_CONFIDENT_ANSWER');
  });

  it('approves as-is through the reply path (citations stripped) and records the outcome', async () => {
    const t = await refundTicket('Approve as is');
    await settleAi(inst);
    const draft = (await ticketAi(agent, t.id)).drafts[0];
    const viewerTry = await request(inst.app)
      .post(`${ws(viewer)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(viewer.accessToken))
      .send({});
    expect(viewerTry.status).toBe(403);
    const res = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({ status: 'pending' });
    expect(res.status).toBe(200);
    expect(res.body.draft).toMatchObject({
      status: 'sent',
      outcome: 'accepted',
      editDistance: 0,
      decidedBy: agent.userId,
    });
    expect(res.body.reply.message.direction).toBe('out');
    expect(res.body.reply.message.text).not.toMatch(/\[\d\]/);
    expect(res.body.draft.sentMessageId).toBe(res.body.reply.message.id);
    const again = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({});
    expect(again.status).toBe(409);
    expect(again.body.error.reason).toBe('DRAFT_NOT_PENDING');
    await settleAi(inst);
    const mail = await jobsOf('mail.send', owner.workspaceId);
    expect(mail.some((j) => j.payload['messageId'] === res.body.reply.message.id)).toBe(true);
  });

  it('records an edited approval with its edit distance, and rejects with a reason', async () => {
    const t = await refundTicket('Edit me');
    await settleAi(inst);
    const draft = (await ticketAi(agent, t.id)).drafts[0];
    const edited = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({
        text: 'Hi Priya, annual plans can be refunded within 14 days [1]. Card refunds take 5 to 10 business days [1].',
      });
    expect(edited.status).toBe(200);
    expect(edited.body.draft.outcome).toBe('edited');
    expect(edited.body.draft.editDistance).toBeGreaterThan(0);
    expect(edited.body.draft.editRatio).toBeGreaterThan(0);
    expect(edited.body.draft.editRatio).toBeLessThan(1);

    // Regenerate (quota-aware, bypasses the cache) replaces the pending draft; reject the new one.
    const regen = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts`)
      .set(bearer(agent.accessToken));
    expect(regen.status).toBe(202);
    await settleAi(inst);
    const regenerated = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts`)
      .set(bearer(agent.accessToken));
    expect(regenerated.status).toBe(202);
    await settleAi(inst);
    const drafts = (await ticketAi(agent, t.id)).drafts;
    expect(drafts.map((d: any) => d.status)).toEqual(['proposed', 'discarded', 'sent']);
    expect(drafts[1].outcome).toBe('superseded');
    const rejected = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${drafts[0].id}/reject`)
      .set(bearer(agent.accessToken))
      .send({ reason: 'Tone is off' });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({
      status: 'discarded',
      outcome: 'rejected',
      rejectReason: 'Tone is off',
    });
  });

  it('requires an explicit confirmation to answer an unverified sender', async () => {
    const t = await refundTicket('Unverified sender');
    await runAsSystem('test: mark unverified', () =>
      ticketingModels(stores.mongo.connection).tickets.updateOne(
        { _id: new mongoose.Types.ObjectId(t.id) },
        { $set: { unverifiedSender: true } },
      ),
    );
    await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts`)
      .set(bearer(agent.accessToken))
      .expect(202);
    await settleAi(inst);
    const draft = (await ticketAi(agent, t.id)).drafts[0];
    expect(draft.flags).toContain('unverified_sender');
    const blocked = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({});
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.reason).toBe('UNVERIFIED_SENDER_CONFIRMATION_REQUIRED');
    const ok = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/drafts/${draft.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({ confirmUnverifiedSender: true });
    expect(ok.status).toBe(200);
  });
});

describe('agent tools with approval', () => {
  let owner: TestUser;
  let agent: TestUser;
  let secret = '';
  const host = 'orders.example.test';

  beforeAll(async () => {
    owner = await newWorkspace({ toolsEnabled: true });
    agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    await publishArticle(
      owner,
      'Shipping',
      '# Shipping\n\nOrders ship within 2 business days and tracking is emailed when the parcel leaves the warehouse.',
      'public',
    );
    dns.set(host, [ENDPOINT_IP]);
    const res = await request(inst.app)
      .put(`${ws(owner)}/ai/tools/get-order-status`)
      .set(bearer(owner.accessToken))
      .send({ endpointUrl: `http://${host}:${String(endpoint.port)}/order-status` });
    expect(res.status).toBe(200);
    expect(res.body.signingSecret).toMatch(/^whsec_/);
    expect(res.body.tool).toMatchObject({
      enabled: true,
      allowedHost: host,
      hasSigningSecret: true,
    });
    secret = res.body.signingSecret;
    const list = await request(inst.app)
      .get(`${ws(owner)}/ai/tools`)
      .set(bearer(owner.accessToken));
    expect(JSON.stringify(list.body)).not.toContain(secret);
  });

  const orderTicket = () =>
    createTicket(inst, owner, {
      subject: 'Where is my order shipping',
      text: 'My order A-10023 has not arrived. When do orders ship and is tracking emailed?',
    });
  const proposeTools = () => {
    inst.groq.fallback = (req) =>
      result(
        isDraft(req)
          ? draftJson({
              reply: 'Orders ship within 2 business days [1].',
              toolCalls: [
                {
                  tool: 'getOrderStatus',
                  args: { orderId: 'A-10023' },
                  rationale: 'customer gave an order reference',
                },
                { tool: 'tagTicket', args: { tags: ['shipping'] }, rationale: 'topic' },
                { tool: 'deleteAllTickets', args: {}, rationale: 'not on the allowlist' },
                {
                  tool: 'getOrderStatus',
                  args: { orderId: 'Z-99999' },
                  rationale: 'not in the ticket',
                },
              ],
            })
          : triageJson({ category: 'shipping' }),
      );
  };

  it('stores allowlisted proposals only; nothing runs until a member approves', async () => {
    proposeTools();
    const t = await orderTicket();
    await settleAi(inst);
    const ai = await ticketAi(agent, t.id);
    expect(ai.actions.map((a: any) => a.tool).sort()).toEqual(['getOrderStatus', 'tagTicket']);
    expect(ai.actions.every((a: any) => a.status === 'proposed')).toBe(true);
    expect(endpoint.requests).toHaveLength(0);
    expect(await jobsOf('ai.action.execute', owner.workspaceId)).toHaveLength(0);
  });

  it('executes an approved getOrderStatus as a signed request and notes the result', async () => {
    proposeTools();
    endpoint.requests.length = 0;
    const t = await orderTicket();
    await settleAi(inst);
    const action = (await ticketAi(agent, t.id)).actions.find(
      (a: any) => a.tool === 'getOrderStatus',
    );
    const res = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/actions/${action.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('approved');
    await settleAi(inst);
    expect(endpoint.requests).toHaveLength(1);
    const call = must(endpoint.requests[0]);
    expect(JSON.parse(call.body)).toEqual({ tool: 'getOrderStatus', orderId: 'A-10023' });
    const sig = String(call.headers['x-resolve-signature']);
    const t0 = must(/t=(\d+)/.exec(sig)?.[1]);
    const base = `${t0}.POST./order-status.${createHash('sha256').update(call.body).digest('hex')}`;
    expect(sig).toBe(`t=${t0},v1=${createHmac('sha256', secret).update(base).digest('hex')}`);
    expect(call.headers.cookie).toBeUndefined();
    expect(call.headers.authorization).toBeUndefined();
    const after = (await ticketAi(agent, t.id)).actions.find((a: any) => a.id === action.id);
    expect(after).toMatchObject({ status: 'succeeded', decidedBy: agent.userId });
    expect(after.result).toContain('status: shipped');
    const thread = await getTicket(owner, t.id);
    expect(
      thread.messages.some(
        (m: any) => m.direction === 'internal' && m.text.includes('status: shipped'),
      ),
    ).toBe(true);
    // Approving twice is refused.
    const again = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/actions/${action.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({});
    expect(again.body.error.reason).toBe('ACTION_NOT_PENDING');
  });

  it('applies an approved tag and records a rejected action without running it', async () => {
    proposeTools();
    const t = await orderTicket();
    await settleAi(inst);
    const actions = (await ticketAi(agent, t.id)).actions;
    const tag = actions.find((a: any) => a.tool === 'tagTicket');
    const order = actions.find((a: any) => a.tool === 'getOrderStatus');
    await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/actions/${tag.id}/approve`)
      .set(bearer(agent.accessToken))
      .send({})
      .expect(200);
    const before = endpoint.requests.length;
    const rej = await request(inst.app)
      .post(`${ws(agent)}/tickets/${t.id}/ai/actions/${order.id}/reject`)
      .set(bearer(agent.accessToken))
      .send({ reason: 'Customer already has tracking' });
    expect(rej.body).toMatchObject({
      status: 'rejected',
      rejectReason: 'Customer already has tracking',
    });
    await settleAi(inst);
    expect(endpoint.requests.length).toBe(before);
    expect((await getTicket(owner, t.id)).ticket.tags).toContain('shipping');
  });

  it('blocks SSRF: private, loopback and metadata endpoints, rebinding, redirects and oversized answers', async () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data',
      'http://127.0.0.1:8080/x',
      'http://10.0.0.8/orders',
      'http://[::1]/orders',
      'http://[::ffff:127.0.0.1]/orders',
      'http://user:pw@orders.example.test/orders',
    ]) {
      const res = await request(inst.app)
        .put(`${ws(owner)}/ai/tools/get-order-status`)
        .set(bearer(owner.accessToken))
        .send({ endpointUrl: url });
      expect(res.status, url).toBe(400);
    }
    dns.set('rebind.example.test', ['93.184.216.34', '192.168.1.10']);
    const mixed = await request(inst.app)
      .put(`${ws(owner)}/ai/tools/get-order-status`)
      .set(bearer(owner.accessToken))
      .send({ endpointUrl: 'http://rebind.example.test/orders' });
    expect(mixed.status).toBe(400);

    const run = async () => {
      proposeTools();
      const t = await orderTicket();
      await settleAi(inst);
      const action = (await ticketAi(agent, t.id)).actions.find(
        (a: any) => a.tool === 'getOrderStatus',
      );
      await request(inst.app)
        .post(`${ws(agent)}/tickets/${t.id}/ai/actions/${action.id}/approve`)
        .set(bearer(agent.accessToken))
        .send({})
        .expect(200);
      await settleAi(inst);
      return (await ticketAi(agent, t.id)).actions.find((a: any) => a.id === action.id);
    };

    // DNS rebinding: the host now resolves to a private address at execution time.
    dns.set(host, ['10.1.2.3']);
    const rebound = await run();
    expect(rebound.status).toBe('failed');
    expect(rebound.error).toContain('blocked_address');
    dns.set(host, [ENDPOINT_IP]);

    // A redirect to the metadata service is never followed.
    endpoint.handler = (_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
    };
    expect((await run()).error).toContain('redirect_blocked');

    // Oversized responses are cut off.
    endpoint.handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ blob: 'x'.repeat(200_000) }));
    };
    expect((await run()).error).toContain('response_too_large');
    endpoint.handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ orderId: 'A-10023', status: 'shipped' }));
    };
  });
});

describe('call log retention', () => {
  it('stamps entries with the retention window and prunes when the window shrinks', async () => {
    const owner = await newWorkspace({ draftsEnabled: false, logRetentionDays: 30 });
    await createTicket(inst, owner);
    await settleAi(inst);
    const list = await request(inst.app)
      .get(`${ws(owner)}/ai/calls`)
      .set(bearer(owner.accessToken));
    expect(list.status).toBe(200);
    const entry = list.body.calls[0];
    const days = (Date.parse(entry.expiresAt) - Date.parse(entry.createdAt)) / 86_400_000;
    expect(Math.round(days)).toBe(30);
    expect(entry.redaction.applied).toBe(true);
    await runAsSystem('test: age call', () =>
      inst.api.ai.repo.m.calls.updateMany(
        { workspaceId: owner.workspaceId },
        { $set: { createdAt: new Date(Date.now() - 10 * 86_400_000) } },
      ),
    );
    await request(inst.app)
      .patch(`${ws(owner)}/ai/settings`)
      .set(bearer(owner.accessToken))
      .send({ logRetentionDays: 7 })
      .expect(200);
    const after = await request(inst.app)
      .get(`${ws(owner)}/ai/calls`)
      .set(bearer(owner.accessToken));
    expect(after.body.calls).toHaveLength(0);
  });
});
