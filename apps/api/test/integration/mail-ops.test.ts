/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  createTicket,
  settleJobs,
  startTicketingInstance,
  ticketMails,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/** Operator kill switch for outbound mail (Phase 3 final check FC-M1, ADR-0018). */
const TOKEN = 'op_'.padEnd(48, 'k');
const HEADER = 'x-resolve-operator-token';

let stores: Stores;
let inst: TicketingInstance;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores, {
    operatorTokens: [{ label: 'harsh', sha256: createHash('sha256').update(TOKEN).digest('hex') }],
  });
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});
beforeEach(async () => {
  await resetDatabase(stores.db);
});

describe('outbound mail kill switch (FC-M1)', () => {
  it('is invisible without the operator token and when no token is configured', async () => {
    expect((await request(inst.app).get(`${API}/ops/mail-pauses`)).status).toBe(404);
    expect(
      (await request(inst.app).get(`${API}/ops/mail-pauses`).set(HEADER, 'x'.repeat(48))).status,
    ).toBe(404);
    // Before validation and limiters (review L2): a malformed body without a token is 404 too,
    // and repeated probes never turn into a distinguishable 429.
    expect((await request(inst.app).post(`${API}/ops/mail-pauses`).send({})).status).toBe(404);
    for (let i = 0; i < 35; i++) {
      expect((await request(inst.app).get(`${API}/ops/mail-pauses`)).status).toBe(404);
    }
    const owner = await createUser(inst);
    // A workspace owner is not an operator.
    expect(
      (
        await request(inst.app)
          .post(`${API}/ops/mail-pauses`)
          .set(bearer(owner.accessToken))
          .send({ scope: 'global', reason: 'x' })
      ).status,
    ).toBe(404);
    const plain = startTicketingInstance(stores);
    try {
      expect(
        (await request(plain.app).get(`${API}/ops/mail-pauses`).set(HEADER, TOKEN)).status,
      ).toBe(404);
    } finally {
      await plain.api.stop();
    }
  });

  it('pauses a workspace: its replies wait (not dropped), others flow; lifting resumes; audited', async () => {
    const paused = await createUser(inst);
    const other = await createUser(inst);
    const created = await request(inst.app)
      .post(`${API}/ops/mail-pauses`)
      .set(HEADER, TOKEN)
      .send({ scope: 'workspace', targetId: paused.workspaceId, reason: 'reply spam report' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ scope: 'workspace', includeAccountMail: false });
    const bad = await request(inst.app)
      .post(`${API}/ops/mail-pauses`)
      .set(HEADER, TOKEN)
      .send({ scope: 'workspace', reason: 'no target' });
    expect(bad.status).toBe(400);

    const reply = async (u: typeof paused, to: string) => {
      const t = await createTicket(inst, u, { customer: { email: to } });
      const res = await request(inst.app)
        .post(`${API}/workspaces/${u.workspaceId}/tickets/${t.id}/replies`)
        .set(bearer(u.accessToken))
        .send({ text: 'Hello' });
      expect(res.status).toBe(201);
      return t.id;
    };
    const held = await reply(paused, 'held@customers.example');
    await reply(other, 'flows@customers.example');
    await settleJobs(inst, { followRetries: false });
    expect(ticketMails(inst, 'held@customers.example')).toHaveLength(0);
    expect(ticketMails(inst, 'flows@customers.example')).toHaveLength(1);
    const detail = await request(inst.app)
      .get(`${API}/workspaces/${paused.workspaceId}/tickets/${held}`)
      .set(bearer(paused.accessToken));
    const out = (
      detail.body.messages as {
        direction: string;
        delivery: { status: string; lastError: string };
      }[]
    ).find((m) => m.direction === 'out');
    expect(out?.delivery).toMatchObject({ status: 'queued' });
    expect(out?.delivery.lastError).toContain('(paused)');

    const list = await request(inst.app).get(`${API}/ops/mail-pauses`).set(HEADER, TOKEN);
    expect(list.body.pauses).toHaveLength(1);
    const lifted = await request(inst.app)
      .delete(`${API}/ops/mail-pauses/${String(created.body.id)}`)
      .set(HEADER, TOKEN);
    expect(lifted.status).toBe(204);
    // The deferred reply is retried after the pause window and goes out.
    inst.clock.set(inst.clock.now().getTime() + 25 * 60_000);
    await settleJobs(inst);
    expect(ticketMails(inst, 'held@customers.example')).toHaveLength(1);
    const audit = await request(inst.app)
      .get(`${API}/workspaces/${paused.workspaceId}/audit-logs?limit=100`)
      .set(bearer(paused.accessToken));
    const actions = (audit.body.entries as { action: string }[]).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['mail.paused', 'mail.resumed']));
    const pausedEntry = (
      audit.body.entries as { action: string; meta: { operator?: string } }[]
    ).find((e) => e.action === 'mail.paused');
    expect(pausedEntry?.meta.operator).toBe('harsh'); // the named operator who acted
  });
});
