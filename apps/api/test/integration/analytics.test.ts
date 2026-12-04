/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import {
  analyticsDaysResponseSchema,
  analyticsSummarySchema,
  csatSurveySchema,
  type AnalyticsDay,
} from '@resolve/shared';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ticketingModels } from '../../src/infra/mongo/models/ticketing.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import { aiModels } from '../../src/modules/ai/repository.js';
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
  createChannel,
  createTicket,
  startTicketingInstance,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/**
 * Phase 6 analytics: rollups against a seeded fixture (exact values, Asia/Kolkata day edges),
 * DST days (23/25 hours), range paging, summary, CSV export with formula-injection protection,
 * RBAC and cross-tenant isolation, and the CSAT link (tampering, expiry, single use).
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

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;
const at = (iso: string) => new Date(iso);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let seq = 0;

interface Seed {
  createdAt: string;
  channel?: 'email' | 'api' | 'widget';
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  status?: 'open' | 'pending' | 'resolved' | 'closed';
  firstResponseAt?: string;
  resolvedAt?: string;
  closedAt?: string;
  frDue?: string;
  resDue?: string;
  frBreached?: string;
  resBreached?: string;
  outbound?: number;
  csat?: { score: number; comment?: string; at: string };
  subject?: string;
  /** AI-first chat (ADR-0019): when the team's clock started (handover). */
  slaStartedAt?: string;
  /** Resolved by the AI (state ai_resolved) at this time. */
  aiResolvedAt?: string;
}

/** Inserts fixture tickets directly (tenant scope), bypassing the services. */
async function seedTickets(workspaceId: string, seeds: Seed[]): Promise<mongoose.Types.ObjectId[]> {
  return runInTenant({ workspaceId: toWorkspaceId(workspaceId) }, async () => {
    const docs = seeds.map((s) => ({
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      number: ++seq,
      subject: s.subject ?? `Fixture ${String(seq)}`,
      status: s.status ?? (s.resolvedAt ? 'resolved' : 'open'),
      priority: s.priority ?? 'normal',
      category: null,
      sentiment: null,
      aiStatus: null,
      channel: s.channel ?? 'email',
      channelId: null,
      customer: {
        id: new mongoose.Types.ObjectId(),
        email: `c${String(seq)}@x.example`,
        name: null,
      },
      assigneeId: null,
      tags: [],
      sla: {
        firstResponseDueAt: s.frDue ? at(s.frDue) : null,
        resolutionDueAt: s.resDue ? at(s.resDue) : null,
        firstResponseBreachedAt: s.frBreached ? at(s.frBreached) : null,
        resolutionBreachedAt: s.resBreached ? at(s.resBreached) : null,
      },
      slaDueAt: null,
      slaBreached: Boolean(s.frBreached ?? s.resBreached),
      firstResponseAt: s.firstResponseAt ? at(s.firstResponseAt) : null,
      resolvedAt: s.resolvedAt ? at(s.resolvedAt) : null,
      closedAt: s.closedAt ? at(s.closedAt) : null,
      lastMessageAt: at(s.createdAt),
      counts: { inbound: 1, outbound: s.outbound ?? 0, notes: 0 },
      mergedIntoId: null,
      replyToken: `rt${String(seq)}${Math.random().toString(36).slice(2)}`,
      unverifiedSender: false,
      csat: s.csat
        ? { score: s.csat.score, comment: s.csat.comment ?? null, at: at(s.csat.at) }
        : null,
      ...(s.slaStartedAt ? { slaStartedAt: at(s.slaStartedAt) } : {}),
      aiChat: s.aiResolvedAt
        ? {
            state: 'ai_resolved',
            turns: 1,
            startedAt: at(s.createdAt),
            resolution: { by: 'visitor_confirmed', at: at(s.aiResolvedAt) },
          }
        : null,
      createdAt: at(s.createdAt),
      updatedAt: at(s.createdAt),
    }));
    await ticketingModels(stores.mongo.connection).tickets.insertMany(docs);
    return docs.map((d) => d._id);
  });
}

async function setTimezone(owner: TestUser, timezone: string) {
  const res = await request(inst.app)
    .patch(`${ws(owner)}/analytics/settings`)
    .set(bearer(owner.accessToken))
    .send({ timezone });
  expect(res.status, res.text).toBe(200);
}

async function rollup(workspaceId: string, from: string, to: string) {
  await runInTenant({ workspaceId: toWorkspaceId(workspaceId) }, () =>
    inst.api.integrations.analytics.rollup(workspaceId, { from, to }),
  );
}

async function days(owner: TestUser, from: string, to: string): Promise<AnalyticsDay[]> {
  const res = await request(inst.app)
    .get(`${ws(owner)}/analytics/days?from=${from}&to=${to}`)
    .set(bearer(owner.accessToken));
  expect(res.status, res.text).toBe(200);
  return analyticsDaysResponseSchema.parse(res.body).days;
}

/** Runs jobs of `types` until none is due; moves the manual clock to the next one when asked. */
async function settle(types: string[], follow = false): Promise<void> {
  const { queue, runner } = inst.api.ticketing;
  for (let step = 0; step < 20; step++) {
    const started = Date.now();
    for (;;) {
      await runner.idle();
      const busy = await runAsSystem('test: jobs', () =>
        queue.model.countDocuments({
          type: op({ $in: types }),
          $or: [{ status: 'queued', runAt: op({ $lte: inst.clock.now() }) }, { status: 'running' }],
        }),
      );
      if (busy === 0) break;
      if (Date.now() - started > 60_000) throw new Error('jobs did not settle');
      await sleep(20);
    }
    if (!follow) return;
    const next = await runAsSystem('test: next job', () =>
      queue.model
        .findOne({ type: op({ $in: types }), status: 'queued' })
        .sort({ runAt: 1 })
        .lean(),
    );
    if (!next) return;
    inst.clock.set(Math.max(inst.clock.now().getTime(), next.runAt.getTime()));
  }
}

describe('rollups against a seeded fixture (Asia/Kolkata)', () => {
  it('computes every metric of a local day exactly, with day edges at 18:30 UTC', async () => {
    const owner = await createUser(inst);
    await setTimezone(owner, 'Asia/Kolkata');
    const [t1, , t3] = await seedTickets(owner.workspaceId, [
      // T1: 00:01 local on the 10th; answered in 1 h, resolved in 6 h, both within SLA; CSAT 5.
      {
        createdAt: '2026-11-09T18:31:00Z',
        priority: 'high',
        firstResponseAt: '2026-11-09T19:31:00Z',
        frDue: '2026-11-09T20:31:00Z',
        resolvedAt: '2026-11-10T00:31:00Z',
        resDue: '2026-11-10T18:31:00Z',
        outbound: 1,
        csat: { score: 5, at: '2026-11-10T10:00:00Z' },
      },
      // T2: 23:59 local on the 9th; answered late on the 10th (breach at 03:59 local); open.
      {
        createdAt: '2026-11-09T18:29:00Z',
        channel: 'api',
        firstResponseAt: '2026-11-10T06:29:00Z',
        frDue: '2026-11-09T22:29:00Z',
        frBreached: '2026-11-09T22:29:00Z',
      },
      // T3: 17:30 local on the 10th; resolved after its SLA (breach) by an approved AI draft.
      {
        createdAt: '2026-11-10T12:00:00Z',
        channel: 'widget',
        priority: 'urgent',
        resolvedAt: '2026-11-10T13:00:00Z',
        resDue: '2026-11-10T12:30:00Z',
        resBreached: '2026-11-10T12:30:00Z',
        outbound: 1,
      },
      // T4: exactly midnight local of the 11th: not on the 10th.
      { createdAt: '2026-11-10T18:30:00Z', channel: 'api' },
    ]);
    await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, async () => {
      const ai = aiModels(stores.mongo.connection);
      const draft = (ticketId: unknown, outcome: string, decidedAt: string, extra = {}) => ({
        workspaceId: owner.workspaceId,
        ticketId,
        status: outcome === 'rejected' ? 'discarded' : 'sent',
        body: 'x',
        promptVersion: 'v1',
        outcome,
        decidedAt: at(decidedAt),
        createdAt: at(decidedAt),
        updatedAt: at(decidedAt),
        ...extra,
      });
      await ai.drafts.insertMany([
        draft(t3, 'accepted', '2026-11-10T12:50:00Z', {
          sentMessageId: new mongoose.Types.ObjectId(),
        }),
        draft(t1, 'edited', '2026-11-10T01:00:00Z', {
          editRatio: 0.2,
          sentMessageId: new mongoose.Types.ObjectId(),
        }),
        draft(t1, 'rejected', '2026-11-10T02:00:00Z'),
      ]);
      const triage = (ticketId: unknown, createdAt: string, overrides: { at: Date }[] = []) => ({
        workspaceId: owner.workspaceId,
        ticketId,
        priority: 'normal',
        sentiment: 'neutral',
        language: 'en',
        provider: 'groq',
        model: 'm',
        promptVersion: 'v1',
        overrides: overrides.map((o) => ({
          field: 'priority',
          aiValue: 'normal',
          value: 'high',
          by: null,
          source: 'manual',
          at: o.at,
        })),
        createdAt: at(createdAt),
        updatedAt: at(createdAt),
      });
      await ai.triage.insertMany([
        triage(t1, '2026-11-09T18:32:00Z'),
        triage(t3, '2026-11-10T12:01:00Z', [{ at: at('2026-11-10T12:10:00Z') }]),
      ]);
    });
    await rollup(owner.workspaceId, '2026-11-09', '2026-11-11');
    const [d9, d10, d11] = await days(owner, '2026-11-09', '2026-11-11');
    expect(d9).toMatchObject({
      day: '2026-11-09',
      created: { total: 1 },
      backlogEnd: { total: 1 },
    });
    expect(d10).toMatchObject({
      day: '2026-11-10',
      timezone: 'Asia/Kolkata',
      created: { total: 2, byChannel: { email: 1, widget: 1 }, byPriority: { high: 1, urgent: 1 } },
      firstResponse: { count: 2, meanSec: 23_400, medianSec: 3_600, p90Sec: 43_200 },
      resolution: { count: 2, meanSec: 12_600, medianSec: 3_600, p90Sec: 21_600 },
      backlogEnd: { total: 1, byPriority: { normal: 1 } },
      sla: { firstResponse: { met: 1, breached: 1 }, resolution: { met: 1, breached: 1 } },
      ai: {
        resolved: 2,
        aiHandled: 1,
        triaged: 2,
        overridden: 1,
        drafts: { accepted: 1, edited: 1, rejected: 1, meanEditRatio: 0.2 },
      },
      csat: { responses: 1, average: 5, distribution: [0, 0, 0, 0, 1] },
    });
    expect(d10?.created.byHour).toHaveLength(24);
    expect(d10?.created.byHour[0]).toBe(1);
    expect(d10?.created.byHour[17]).toBe(1);
    expect(d11).toMatchObject({
      day: '2026-11-11',
      created: { total: 1 },
      backlogEnd: { total: 2 },
    });

    const summary = analyticsSummarySchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/analytics/summary?from=2026-11-09&to=2026-11-11`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(summary).toMatchObject({
      created: 4,
      createdByChannel: { email: 1, api: 2, widget: 1 },
      backlogEnd: 2,
      slaAttainment: { firstResponse: 0.5, resolution: 0.5, breaches: 2 },
      aiHandledShare: 0.5,
      triageOverrideRate: 0.5,
      drafts: { accepted: 1, edited: 1, rejected: 1, meanEditRatio: 0.2 },
      csat: { responses: 1, average: 5 },
    });
    expect(summary.firstResponse.count).toBe(2);

    // Cursor paging, oldest first.
    const page1 = analyticsDaysResponseSchema.parse(
      (
        await request(inst.app)
          .get(`${ws(owner)}/analytics/days?from=2026-11-01&to=2026-11-30&limit=2`)
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(page1.days.map((d) => d.day)).toEqual(['2026-11-09', '2026-11-10']);
    const page2 = analyticsDaysResponseSchema.parse(
      (
        await request(inst.app)
          .get(
            `${ws(owner)}/analytics/days?from=2026-11-01&to=2026-11-30&limit=2&cursor=${page1.nextCursor ?? ''}`,
          )
          .set(bearer(owner.accessToken))
      ).body,
    );
    expect(page2.days.map((d) => d.day)).toEqual(['2026-11-11']);
    expect(page2.nextCursor).toBeNull();
  });

  it('team times start at the handover; chats the AI resolved are not team resolutions', async () => {
    const owner = await createUser(inst);
    await setTimezone(owner, 'Asia/Kolkata');
    await seedTickets(owner.workspaceId, [
      // AI-first chat handed over after an hour: the team answered 10 min and resolved 60 min later.
      {
        createdAt: '2026-06-10T04:00:00Z',
        channel: 'widget',
        slaStartedAt: '2026-06-10T05:00:00Z',
        firstResponseAt: '2026-06-10T05:10:00Z',
        resolvedAt: '2026-06-10T06:00:00Z',
      },
      // Resolved by the AI: not a team resolution (reported under aiChat).
      {
        createdAt: '2026-06-10T04:00:00Z',
        channel: 'widget',
        resolvedAt: '2026-06-10T04:05:00Z',
        aiResolvedAt: '2026-06-10T04:05:00Z',
      },
      // Classic email ticket: from creation.
      {
        createdAt: '2026-06-10T04:00:00Z',
        firstResponseAt: '2026-06-10T04:30:00Z',
        resolvedAt: '2026-06-10T05:00:00Z',
      },
    ]);
    await rollup(owner.workspaceId, '2026-06-10', '2026-06-10');
    const [day] = await days(owner, '2026-06-10', '2026-06-10');
    expect(day?.firstResponse).toMatchObject({ count: 2, meanSec: 1_200 });
    expect(day?.resolution).toMatchObject({ count: 2, meanSec: 3_600, medianSec: 3_600 });
    expect(day?.ai.resolved).toBe(2);
  });

  it('counts DST days as 23 and 25 local hours (America/New_York)', async () => {
    const owner = await createUser(inst);
    await setTimezone(owner, 'America/New_York');
    await seedTickets(owner.workspaceId, [
      { createdAt: '2026-03-08T06:30:00Z' }, // 01:30 EST, elapsed hour 1
      { createdAt: '2026-03-08T07:30:00Z' }, // 03:30 EDT (02:00-03:00 does not exist), hour 2
      { createdAt: '2026-03-09T03:59:00Z' }, // 23:59 EDT on the 8th, last hour (22)
      { createdAt: '2026-11-01T05:30:00Z', resolvedAt: '2026-11-01T06:30:00Z' }, // 01:30 EDT
      { createdAt: '2026-11-01T06:30:00Z' }, // 01:30 EST (the repeated hour)
      { createdAt: '2026-11-02T04:59:00Z' }, // 23:59 EST on 1 November, hour 24
    ]);
    await rollup(owner.workspaceId, '2026-03-08', '2026-03-08');
    await rollup(owner.workspaceId, '2026-11-01', '2026-11-01');
    const [spring] = await days(owner, '2026-03-08', '2026-03-08');
    const [autumn] = await days(owner, '2026-11-01', '2026-11-01');
    expect(spring?.created.byHour).toHaveLength(23);
    expect(spring?.created.total).toBe(3);
    expect([
      spring?.created.byHour[1],
      spring?.created.byHour[2],
      spring?.created.byHour[22],
    ]).toEqual([1, 1, 1]);
    expect(autumn?.created.byHour).toHaveLength(25);
    expect(autumn?.created.total).toBe(3);
    expect([
      autumn?.created.byHour[1],
      autumn?.created.byHour[2],
      autumn?.created.byHour[24],
    ]).toEqual([1, 1, 1]);
    expect(autumn?.resolution).toMatchObject({ count: 1, medianSec: 3_600 });
  });
});

describe('access, isolation and CSV export', () => {
  it('readers per RBAC; settings need workspace.update; other workspaces see nothing', async () => {
    const owner = await createUser(inst);
    const viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    await seedTickets(owner.workspaceId, [{ createdAt: '2026-11-10T10:00:00Z' }]);
    await rollup(owner.workspaceId, '2026-11-10', '2026-11-10');
    expect(await days(viewer, '2026-11-10', '2026-11-10')).toHaveLength(1);
    const forbidden = await request(inst.app)
      .patch(`${ws(owner)}/analytics/settings`)
      .set(bearer(agent.accessToken))
      .send({ csatEnabled: false });
    expect(forbidden.status).toBe(403);
    const badTz = await request(inst.app)
      .patch(`${ws(owner)}/analytics/settings`)
      .set(bearer(owner.accessToken))
      .send({ timezone: 'Mars/Olympus' });
    expect(badTz.status).toBe(400);
    const outsider = await createUser(inst);
    const foreign = await request(inst.app)
      .get(`${ws(owner)}/analytics/days?from=2026-11-10&to=2026-11-10`)
      .set(bearer(outsider.accessToken));
    expect(foreign.status).toBe(404);
    expect(await days(outsider, '2026-11-10', '2026-11-10')).toHaveLength(0);
    // API keys need the analytics.read scope.
    const key = async (scopes: string[]) =>
      (
        (
          await request(inst.app)
            .post(`${ws(owner)}/api-keys`)
            .set(bearer(owner.accessToken))
            .send({ name: 'bi', scopes })
        ).body as { secret: string }
      ).secret;
    const reader = await key(['analytics.read']);
    const other = await key(['tickets.read']);
    const q = `${ws(owner)}/analytics/days?from=2026-11-10&to=2026-11-10`;
    expect((await request(inst.app).get(q).set(bearer(reader))).status).toBe(200);
    expect((await request(inst.app).get(q).set(bearer(other))).status).toBe(403);
    const range = await request(inst.app)
      .get(`${ws(owner)}/analytics/days?from=2026-11-10&to=2025-11-10`)
      .set(bearer(owner.accessToken));
    expect(range.status).toBe(400);
  });

  it('exports CSV with spreadsheet formulas neutralised (CSV injection)', async () => {
    const owner = await createUser(inst);
    const evil = [
      '=HYPERLINK("http://evil.example","click")',
      '+1+1',
      '-2+3',
      '@SUM(A1)',
      '\tTAB',
      '  =indented',
      'plain, with "quotes"',
    ];
    await seedTickets(
      owner.workspaceId,
      evil.map((comment, i) => ({
        createdAt: '2026-11-10T09:00:00Z',
        subject: i === 0 ? '=cmd|"/c calc"!A1' : `Subject ${String(i)}`,
        csat: { score: 3, comment, at: `2026-11-10T10:0${String(i)}:00Z` },
      })),
    );
    await rollup(owner.workspaceId, '2026-11-10', '2026-11-10');
    const csat = await request(inst.app)
      .get(`${ws(owner)}/analytics/csat.csv?from=2026-11-10&to=2026-11-10`)
      .set(bearer(owner.accessToken));
    expect(csat.status).toBe(200);
    expect(csat.headers['content-type']).toContain('text/csv');
    expect(csat.headers['content-disposition']).toContain('attachment');
    const text = csat.text;
    expect(text).toContain(`"'=HYPERLINK(""http://evil.example"",""click"")"`);
    expect(text).toContain(`'+1+1`);
    expect(text).toContain(`'-2+3`);
    expect(text).toContain(`'@SUM(A1)`);
    expect(text).toContain(`'\tTAB`);
    expect(text).toContain(`,'  =indented`);
    expect(text).toContain(`"plain, with ""quotes"""`);
    expect(text).toContain(`"'=cmd|""/c calc""!A1"`);
    // No cell starts with a formula character.
    for (const line of text.trim().split('\r\n').slice(1)) {
      for (const cell of line.split(',')) expect(cell).not.toMatch(/^"?[=+\-@]/);
    }
    const daysCsv = await request(inst.app)
      .get(`${ws(owner)}/analytics/days.csv?from=2026-11-10&to=2026-11-10`)
      .set(bearer(owner.accessToken));
    expect(daysCsv.text.split('\r\n')[0]).toMatch(/^day,timezone,created,resolved/);
    expect(daysCsv.text.split('\r\n')[1]).toMatch(/^2026-11-10,UTC,7,0,/);
  });
});

describe('CSAT link', () => {
  const SPF_PASS =
    'Pass (sender SPF authorized) identity=mailfrom; client-ip=192.0.2.1; envelope-from=ann@customer.example';

  async function emailTicket(owner: TestUser, subject: string): Promise<string> {
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const body = {
      MessageID: `pm-${subject}`,
      FromFull: { Email: 'ann@customer.example', Name: 'Ann' },
      ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
      Subject: subject,
      TextBody: 'Help please',
      Headers: [
        { Name: 'Message-ID', Value: `<${subject}.${String(Date.now())}@customer.example>` },
        { Name: 'Received-SPF', Value: SPF_PASS },
      ],
    };
    const basic = `Basic ${Buffer.from(`${c.basicAuth?.username ?? ''}:${c.basicAuth?.password ?? ''}`).toString('base64')}`;
    const res = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
      .set('Authorization', basic)
      .send(body);
    expect(res.body.status).toBe('accepted');
    const list = await request(inst.app)
      .get(`${ws(owner)}/tickets?limit=100`)
      .set(bearer(owner.accessToken));
    const t = (list.body.tickets as { id: string; subject: string }[]).find(
      (x) => x.subject === subject,
    );
    if (!t) throw new Error('fixture');
    return t.id;
  }

  async function resolveAndSurvey(owner: TestUser, ticketId: string): Promise<string | null> {
    const res = await request(inst.app)
      .patch(`${ws(owner)}/tickets/${ticketId}`)
      .set(bearer(owner.accessToken))
      .send({ status: 'resolved' });
    expect(res.status).toBe(200);
    await settle(['csat.request'], true);
    await inst.api.background.drain();
    const mail = readOutbox(inst.outbox)
      .filter((m) => m.tag === 'csat_request' && m.to === 'ann@customer.example')
      .at(-1);
    return mail ? (/#token=(v1\.[A-Za-z0-9_.-]+)&rating=5/.exec(mail.text)?.[1] ?? null) : null;
  }

  it('one-click survey: valid once, tampering is 404, a second submit is 409, results roll up', async () => {
    const owner = await createUser(inst);
    const ticketId = await emailTicket(owner, 'csat-flow');
    const token = await resolveAndSurvey(owner, ticketId);
    if (!token) throw new Error('no survey mail');
    const survey = csatSurveySchema.parse(
      (await request(inst.app).get(`${API}/csat/${token}`)).body,
    );
    expect(survey).toMatchObject({ subject: 'csat-flow', submitted: false });
    const mac = token.slice(-43);
    const tampered = `${token.slice(0, -43)}${mac.startsWith('A') ? 'B' : 'A'}${mac.slice(1)}`;
    expect((await request(inst.app).get(`${API}/csat/${tampered}`)).status).toBe(404);
    const [, payload] = token.split('.');
    const forged = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()) as Record<
      string,
      unknown
    >;
    forged['e'] = 9_999_999_999;
    const forgedToken = `v1.${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${mac}`;
    expect(
      (await request(inst.app).post(`${API}/csat/${forgedToken}`).send({ rating: 1 })).status,
    ).toBe(404);
    expect((await request(inst.app).get(`${API}/csat/not-a-token`)).status).toBe(400);
    const ok = await request(inst.app)
      .post(`${API}/csat/${token}`)
      .send({ rating: 4, comment: '=1+1 thanks' });
    expect(ok.status).toBe(204);
    const again = await request(inst.app).post(`${API}/csat/${token}`).send({ rating: 1 });
    expect(again.status).toBe(409);
    expect((await request(inst.app).get(`${API}/csat/${token}`)).body.submitted).toBe(true);
    const today = new Date(inst.clock.now()).toISOString().slice(0, 10);
    await rollup(owner.workspaceId, today, today);
    const [d] = await days(owner, today, today);
    expect(d?.csat).toMatchObject({ responses: 1, average: 4, distribution: [0, 0, 0, 1, 0] });
  });

  it('threads the survey into the conversation with the ticket’s plus-addressed Reply-To', async () => {
    const owner = await createUser(inst);
    const ticketId = await emailTicket(owner, 'csat-thread');
    const replied = await request(inst.app)
      .post(`${ws(owner)}/tickets/${ticketId}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'Fixed, sorry about that.' });
    expect(replied.status).toBe(201);
    await settle(['mail.send'], true);
    const agentMail = readOutbox(inst.outbox)
      .filter((m) => m.tag === 'ticket_reply' && m.to === 'ann@customer.example')
      .at(-1);
    expect(agentMail?.threading?.replyTo).toMatch(/^resolve\.support\.demo\+.+@gmail\.com$/);
    expect(await resolveAndSurvey(owner, ticketId)).not.toBeNull();
    const survey = readOutbox(inst.outbox)
      .filter((m) => m.tag === 'csat_request' && m.to === 'ann@customer.example')
      .at(-1);
    const threading = survey?.threading;
    // Same routing token as the agent's replies: an answer to the survey reaches this ticket.
    expect(threading?.replyTo).toBe(agentMail?.threading?.replyTo);
    expect(threading?.messageId).toMatch(/@resolve\.test$/);
    expect(threading?.messageId).not.toBe(agentMail?.threading?.messageId);
    // In-Reply-To: the customer's own latest mail, as for agent replies (an id their mailbox
    // certainly holds: the Gmail API replaces the Message-ID of our own mail, ADR-0020).
    // References: the whole conversation.
    expect(threading?.inReplyTo).toMatch(/^csat-thread\.\d+@customer\.example$/);
    expect(threading?.inReplyTo).toBe(agentMail?.threading?.inReplyTo);
    expect(threading?.references).toEqual([
      expect.stringMatching(/^csat-thread\.\d+@customer\.example$/),
      agentMail?.threading?.messageId,
    ]);
  });

  it('stores a reply that quotes the survey without its rating links’ token', async () => {
    // Its own customer: surveys are capped per recipient (2 an hour), and other tests mail Ann.
    const customer = 'quoting.customer@customer.example';
    const owner = await createUser(inst);
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const basic = `Basic ${Buffer.from(`${c.basicAuth?.username ?? ''}:${c.basicAuth?.password ?? ''}`).toString('base64')}`;
    const inbound = (body: Record<string, unknown>) =>
      request(inst.app)
        .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
        .set('Authorization', basic)
        .send(body);
    const first = await inbound({
      MessageID: 'pm-csat-quote-1',
      FromFull: { Email: customer, Name: 'Quinn' },
      ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
      Subject: 'csat-quote',
      TextBody: 'Help please',
      Headers: [
        { Name: 'Message-ID', Value: '<csat-quote.1@customer.example>' },
        { Name: 'Received-SPF', Value: SPF_PASS },
      ],
    });
    expect(first.body.status).toBe('accepted');
    const list = await request(inst.app)
      .get(`${ws(owner)}/tickets?limit=100`)
      .set(bearer(owner.accessToken));
    const ticketId = (list.body.tickets as { id: string; subject: string }[]).find(
      (x) => x.subject === 'csat-quote',
    )?.id;
    if (!ticketId) throw new Error('fixture');
    const resolved = await request(inst.app)
      .patch(`${ws(owner)}/tickets/${ticketId}`)
      .set(bearer(owner.accessToken))
      .send({ status: 'resolved' });
    expect(resolved.status).toBe(200);
    await settle(['csat.request'], true);
    await inst.api.background.drain();
    const survey = readOutbox(inst.outbox)
      .filter((m) => m.tag === 'csat_request' && m.to === customer)
      .at(-1);
    const token = /#token=(v1\.[A-Za-z0-9_.-]+)&rating=5/.exec(survey?.text ?? '')?.[1];
    if (!token) throw new Error('no survey mail');
    // The customer answers the survey; their client quotes it, links and all.
    const quotedText = (survey?.text ?? '')
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
    const reply = await inbound({
      MessageID: 'pm-csat-quote-2',
      FromFull: { Email: customer, Name: 'Quinn' },
      ToFull: [{ Email: survey?.threading?.replyTo ?? '', Name: '' }],
      Subject: `Re: ${survey?.subject ?? ''}`,
      TextBody: `Still broken, actually.\n\nOn Tue, Support wrote:\n${quotedText}`,
      HtmlBody: `<p>Still broken, actually.</p><blockquote>${survey?.html ?? ''}</blockquote>`,
      Headers: [
        { Name: 'Message-ID', Value: '<csat-quote.2@customer.example>' },
        { Name: 'In-Reply-To', Value: `<${survey?.threading?.messageId ?? ''}>` },
        {
          Name: 'References',
          Value: [...(survey?.threading?.references ?? []), survey?.threading?.messageId ?? '']
            .map((id) => `<${id}>`)
            .join(' '),
        },
        { Name: 'Received-SPF', Value: SPF_PASS },
      ],
    });
    expect(reply.body.status).toBe('accepted');
    const detail = await request(inst.app)
      .get(`${ws(owner)}/tickets/${ticketId}`)
      .set(bearer(owner.accessToken));
    const messages = detail.body.messages as { direction: string; text: string }[];
    const answer = messages.filter((m) => m.direction === 'in').at(-1);
    // Threading still works: the answer joined this ticket.
    expect(answer?.text).toContain('Still broken, actually.');
    expect(answer?.text).toContain('csat#token=[redacted]&rating=5');
    // Nothing an agent can see carries the token, or its signature.
    const visible = JSON.stringify(detail.body);
    expect(visible).not.toContain(token);
    expect(visible).not.toContain(token.slice(-43));
    // Only the customer's own copy still works (nothing was rotated).
    expect((await request(inst.app).get(`${API}/csat/${token}`)).status).toBe(200);
  });

  it('links expire; disabled surveys, API tickets and unverified customers get none', async () => {
    const owner = await createUser(inst);
    const ticketId = await emailTicket(owner, 'csat-expiry');
    const token = await resolveAndSurvey(owner, ticketId);
    if (!token) throw new Error('no survey mail');
    inst.clock.set(inst.clock.now().getTime() + 15 * 86_400_000);
    expect((await request(inst.app).get(`${API}/csat/${token}`)).status).toBe(404);
    expect((await request(inst.app).post(`${API}/csat/${token}`).send({ rating: 5 })).status).toBe(
      404,
    );

    // A ticket an agent opened for an address that never wrote in: no survey (no unsolicited mail).
    const before = readOutbox(inst.outbox).filter((m) => m.tag === 'csat_request').length;
    const t = await createTicket(inst, owner, { customer: { email: 'never-wrote@x.example' } });
    await request(inst.app)
      .patch(`${ws(owner)}/tickets/${t.id}`)
      .set(bearer(owner.accessToken))
      .send({ status: 'resolved' });
    await settle(['csat.request'], true);
    // Surveys switched off: none either.
    await request(inst.app)
      .patch(`${ws(owner)}/analytics/settings`)
      .set(bearer(owner.accessToken))
      .send({ csatEnabled: false });
    const t2 = await emailTicket(owner, 'csat-disabled');
    await resolveAndSurvey(owner, t2);
    await inst.api.background.drain();
    expect(readOutbox(inst.outbox).filter((m) => m.tag === 'csat_request')).toHaveLength(before);
  });
});

describe('Phase 6 review fixes (M1, L1, L3)', () => {
  it('allows one rebuild at a time, 3 an hour, and runs long ranges in 31-day chunks', async () => {
    const owner = await createUser(inst);
    const rebuild = (from: string, to: string) =>
      request(inst.app)
        .post(`${ws(owner)}/analytics/rebuild`)
        .set(bearer(owner.accessToken))
        .send({ from, to });
    expect((await rebuild('2026-01-01', '2026-02-15')).status).toBe(202);
    // Still queued or running: a second one is refused.
    expect((await rebuild('2026-01-01', '2026-01-31')).status).toBe(409);
    await settle(['analytics.rollup']);
    // The 46 days ran as two jobs of at most 31 days each.
    const runs = await runAsSystem('test: jobs', () =>
      inst.api.ticketing.queue.model
        .find({ workspaceId: owner.workspaceId, type: 'analytics.rollup', 'payload.rebuild': true })
        .lean(),
    );
    expect(runs.map((j) => j.payload['from']).sort()).toEqual(['2026-01-01', '2026-02-01']);
    expect(runs.every((j) => j.status === 'done')).toBe(true);
    // Three an hour: the next two pass, the fourth is 429.
    for (let i = 0; i < 2; i++) {
      expect((await rebuild('2026-04-01', '2026-04-02')).status).toBe(202);
      await settle(['analytics.rollup']);
    }
    expect((await rebuild('2026-04-01', '2026-04-02')).status).toBe(429);
  });

  it('CSAT links survive an access-secret rotation (previous secret accepted)', async () => {
    const owner = await createUser(inst);
    const ticketId = await (async () => {
      const [id] = await seedTickets(owner.workspaceId, [
        {
          createdAt: '2026-11-10T10:00:00Z',
          status: 'resolved',
          resolvedAt: '2026-11-10T11:00:00Z',
        },
      ]);
      return String(id);
    })();
    // A link signed with the CURRENT secret of `inst`...
    const nonce = 'rotation-nonce';
    await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
      ticketingModels(stores.mongo.connection).tickets.updateOne(
        { workspaceId: owner.workspaceId, _id: new mongoose.Types.ObjectId(ticketId) },
        {
          $set: {
            csatRequest: {
              nonce,
              sentAt: new Date(),
              expiresAt: new Date(Date.now() + 86_400_000),
            },
          },
        },
      ),
    );
    const { csatKey, signCsatToken } = await import('../../src/modules/analytics/csat-token.js');
    const oldSecret = 'test-access-secret-0123456789-abcdefghij';
    const token = signCsatToken(csatKey(oldSecret), {
      w: owner.workspaceId,
      t: ticketId,
      n: nonce,
      e: Math.floor(Date.now() / 1000) + 3_600,
    });
    const rotated = startTicketingInstance(stores, {
      accessTokenSecret: 'rotated-access-secret-0123456789-abcdefgh',
      accessTokenPreviousSecret: oldSecret,
    });
    const after = startTicketingInstance(stores, {
      accessTokenSecret: 'rotated-access-secret-0123456789-abcdefgh',
    });
    try {
      // ...still verifies on an instance that rotated (previous secret), not after the overlap.
      expect((await request(rotated.app).get(`${API}/csat/${token}`)).status).toBe(200);
      expect((await request(after.app).get(`${API}/csat/${token}`)).status).toBe(404);
    } finally {
      await rotated.api.stop();
      await after.api.stop();
    }
  });
});
