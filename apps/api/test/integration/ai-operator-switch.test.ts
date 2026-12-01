/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import * as z from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_AI_CONFIG } from '../../src/config/ai-config.js';
import { RECORDED_LABEL } from '../../src/modules/demo/recorded.js';
import {
  enableAi,
  isTriage,
  resetAiTables,
  result,
  settleAi,
  startAiInstance,
  triageJson,
  type AiInstance,
} from '../helpers/ai-harness.js';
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
  createDemo,
  settle,
  startDemoInstance,
  type DemoInstance,
} from '../helpers/demo-harness.js';
import { createTicket } from '../helpers/ticketing.js';

/**
 * The operator switch for tenant AI (release security RS-M6, AI_TENANT_ENABLE_ALLOWED). With it
 * off, no workspace can enable AI, workspaces that enabled it earlier get no provider call, the
 * settings say so (`operatorAllowed`), and the sandboxed demo keeps working on recorded
 * responses only. Instances run one at a time: they share one job queue.
 */
const OFF = { config: { ...DEFAULT_AI_CONFIG, tenantEnableAllowed: false } };

let stores: Stores;
let earlier: TestUser;

beforeAll(async () => {
  stores = await startStores();
  await resetDatabase(stores.db);
  await resetAiTables(stores);
  // A workspace that enabled AI while the deployment still allowed it.
  const on = startAiInstance(stores);
  try {
    earlier = await createUser(on, { workspaceName: 'Enabled Earlier' });
    await enableAi(on, earlier);
    const view = await request(on.app)
      .get(`${API}/workspaces/${earlier.workspaceId}/ai/settings`)
      .set(bearer(earlier.accessToken));
    expect(view.body).toMatchObject({ enabled: true, operatorAllowed: true });
  } finally {
    await on.api.stop();
  }
});

afterAll(async () => {
  await stopStores(stores);
});

describe('tenant AI switched off by the operator', () => {
  let inst: AiInstance;
  beforeAll(() => {
    inst = startAiInstance(stores, { ai: OFF });
  });
  afterAll(async () => {
    await inst.api.stop();
  });

  it('refuses enabling AI with 403 AI_DISABLED_BY_OPERATOR and stores nothing', async () => {
    const owner = await createUser(inst, { workspaceName: 'New Desk' });
    const base = `${API}/workspaces/${owner.workspaceId}/ai/settings`;
    const before = await request(inst.app).get(base).set(bearer(owner.accessToken));
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ enabled: false, operatorAllowed: false, consent: null });

    const res = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ enabled: true, consentVersion: before.body.currentConsentVersion });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'FORBIDDEN', reason: 'AI_DISABLED_BY_OPERATOR' });

    const after = await request(inst.app).get(base).set(bearer(owner.accessToken));
    expect(after.body).toMatchObject({ enabled: false, consent: null });
    const audit = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/audit-logs?action=ai.consent_recorded`)
      .set(bearer(owner.accessToken));
    expect(audit.body.entries).toEqual([]);
  });

  it('still allows switching AI off and changing other settings', async () => {
    const owner = await createUser(inst, { workspaceName: 'Other Settings' });
    const base = `${API}/workspaces/${owner.workspaceId}/ai/settings`;
    const res = await request(inst.app)
      .patch(base)
      .set(bearer(owner.accessToken))
      .send({ autoTriage: false, enabled: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: false, autoTriage: false, operatorAllowed: false });
  });

  it('makes no provider call for a workspace that enabled AI earlier, and keeps its consent', async () => {
    inst.groq.reset();
    inst.gemini.reset();
    const base = `${API}/workspaces/${earlier.workspaceId}`;
    const view = await request(inst.app)
      .get(`${base}/ai/settings`)
      .set(bearer(earlier.accessToken));
    expect(view.body).toMatchObject({ enabled: false, operatorAllowed: false });
    expect(view.body.consent).not.toBeNull();

    const t = await createTicket(inst, earlier, { subject: 'I was charged twice' });
    await settleAi(inst);
    const manual = await request(inst.app)
      .post(`${base}/tickets/${t.id}/ai/triage`)
      .set(bearer(earlier.accessToken));
    expect(manual.status).toBe(409);
    expect(manual.body.error.reason).toBe('AI_DISABLED');
    const draft = await request(inst.app)
      .post(`${base}/tickets/${t.id}/ai/drafts`)
      .set(bearer(earlier.accessToken));
    expect(draft.status).toBe(409);
    const ai = await request(inst.app)
      .get(`${base}/tickets/${t.id}/ai`)
      .set(bearer(earlier.accessToken));
    expect(ai.body).toMatchObject({ aiEnabled: false, triage: null, drafts: [] });
    expect(inst.groq.calls() + inst.gemini.calls()).toBe(0);
    expect(inst.groq.judgeRequests).toHaveLength(0);
  });

  it('the gateway refuses on its own too (no provider call even with enabled settings)', async () => {
    inst.groq.reset();
    const out = await inst.api.ai.gateway.run({
      workspaceId: earlier.workspaceId as any,
      purpose: 'triage',
      ticketId: null,
      promptVersion: 't',
      system: 'the triage classifier',
      user: 'hello',
      schema: z.looseObject({}),
      maxTokens: 50,
      temperature: 0,
      settings: { enabled: true, providers: ['groq'], logRetentionDays: 30 },
      redaction: { applied: true, counts: {} },
    });
    expect(out).toEqual({ ok: false, reason: 'disabled', callId: null });
    expect(inst.groq.calls()).toBe(0);
  });
});

describe('the live demo with the operator switch off', () => {
  let demoInst: DemoInstance;
  beforeAll(async () => {
    demoInst = startDemoInstance(stores, { ai: OFF });
    await demoInst.api.init();
  });
  afterAll(async () => {
    await demoInst.api.stop();
  });

  it('seeds with AI on but answers only with labelled recorded responses', async () => {
    const demo = await createDemo(demoInst);
    demoInst.groq.reset();
    demoInst.groq.fallback = (req) => result(isTriage(req) ? triageJson() : '{}');
    const ws = `${API}/workspaces/${demo.workspaceId}`;
    const settings = await request(demoInst.app)
      .get(`${ws}/ai/settings`)
      .set(bearer(demo.accessToken));
    expect(settings.body).toMatchObject({ enabled: true, operatorAllowed: true });

    const tickets = await request(demoInst.app)
      .get(`${ws}/tickets?limit=100`)
      .set(bearer(demo.accessToken));
    let target: string | null = null;
    for (const t of tickets.body.tickets as { id: string }[]) {
      const ai = await request(demoInst.app)
        .get(`${ws}/tickets/${t.id}/ai`)
        .set(bearer(demo.accessToken));
      if (!ai.body.triage) {
        target = t.id;
        break;
      }
    }
    expect(target).not.toBeNull();
    const res = await request(demoInst.app)
      .post(`${ws}/tickets/${String(target)}/ai/triage`)
      .set(bearer(demo.accessToken));
    expect(res.status).toBe(202);
    await settle(demoInst);
    const ai = await request(demoInst.app)
      .get(`${ws}/tickets/${String(target)}/ai`)
      .set(bearer(demo.accessToken));
    expect(ai.body.triage.summary).toContain(RECORDED_LABEL);
    expect(demoInst.groq.calls()).toBe(0);
  });
});
