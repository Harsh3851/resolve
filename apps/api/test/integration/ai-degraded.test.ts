/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  bearer,
  createUser,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
} from '../helpers/api-harness.js';
import {
  enableAi,
  resetAiTables,
  settleAi,
  startAiInstance,
  type AiInstance,
} from '../helpers/ai-harness.js';
import { createTicket } from '../helpers/ticketing.js';

/**
 * Degraded mode: AI enabled but no provider configured at all (no keys). Every ticket flow
 * still works; AI work ends as `aiStatus=unavailable` and manual requests are accepted and then
 * degrade the same way. Nothing throws into the request path.
 */
let stores: Stores;
let inst: AiInstance;

beforeAll(async () => {
  stores = await startStores();
  inst = startAiInstance(stores, { providers: [] });
  await resetDatabase(stores.db);
  await resetAiTables(stores);
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('AI fully down', () => {
  it('keeps intake, replies, notes and lists working and marks AI unavailable', async () => {
    const owner = await createUser(inst);
    await enableAi(inst, owner);
    const base = `${API}/workspaces/${owner.workspaceId}`;
    const t = await createTicket(inst, owner, { subject: 'Printer on fire' });
    await settleAi(inst);
    const detail = await request(inst.app)
      .get(`${base}/tickets/${t.id}`)
      .set(bearer(owner.accessToken));
    expect(detail.status).toBe(200);
    expect(detail.body.ticket.aiStatus).toBe('unavailable');

    const reply = await request(inst.app)
      .post(`${base}/tickets/${t.id}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: 'A person is on it.' });
    expect(reply.status).toBe(201);
    const note = await request(inst.app)
      .post(`${base}/tickets/${t.id}/notes`)
      .set(bearer(owner.accessToken))
      .send({ text: 'AI is down, handled manually.' });
    expect(note.status).toBe(201);
    const list = await request(inst.app).get(`${base}/tickets`).set(bearer(owner.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.tickets).toHaveLength(1);

    const draft = await request(inst.app)
      .post(`${base}/tickets/${t.id}/ai/drafts`)
      .set(bearer(owner.accessToken));
    expect(draft.status).toBe(202);
    await settleAi(inst);
    const ai = await request(inst.app)
      .get(`${base}/tickets/${t.id}/ai`)
      .set(bearer(owner.accessToken));
    expect(ai.body.aiStatus).toBe('unavailable');
    // No KB match and no provider: the draft is a "no confident answer" stub, never a guess.
    expect(ai.body.drafts).toHaveLength(1);
    expect(ai.body.drafts[0]).toMatchObject({ noConfidentAnswer: true, body: '', provider: null });

    const settings = await request(inst.app)
      .get(`${base}/ai/settings`)
      .set(bearer(owner.accessToken));
    expect(settings.body.configuredProviders).toEqual([]);
    expect(settings.body.usage.used).toBe(0); // failed operations give their quota back
    const calls = await request(inst.app).get(`${base}/ai/calls`).set(bearer(owner.accessToken));
    expect(calls.body.calls.map((c: { outcome: string }) => c.outcome)).toEqual(['unavailable']);
  });
});
