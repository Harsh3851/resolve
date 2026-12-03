/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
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
  listen,
  openSse,
  startTicketingInstance,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/*
 * Settings > Account display name (T4 task 1): PATCH /auth/me validates and audits the change,
 * GET /auth/me and every members list return the new name, and the dashboards of the user's
 * workspaces (only those) receive a realtime `member.updated` event.
 */

let stores: Stores;
let inst: TicketingInstance;
let server: Server;
let base = '';
let owner: TestUser;
let agent: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores);
  ({ server, base } = await listen(inst));
  await resetDatabase(stores.db);
  owner = await createUser(inst, { displayName: 'Olivia Owner' });
  agent = await addMember(inst, owner, owner.workspaceId, 'agent');
  outsider = await createUser(inst, { displayName: 'Oscar Outsider' });
}, 120_000);

afterAll(async () => {
  server.close();
  await inst.api.stop();
  await stopStores(stores);
});

const patchMe = (token: string, body: unknown) =>
  request(inst.app)
    .patch(`${API}/auth/me`)
    .set(bearer(token))
    .send(body as object);

const profileAudits = (userId: string) =>
  runAsSystem('test read', () =>
    stores.db
      .selectFrom('audit_logs')
      .select(['action', 'actor_id', 'target_id', 'meta', 'workspace_id'])
      .where('audit_logs.action', '=', 'user.profile_updated')
      .where('audit_logs.actor_id', '=', userId)
      .execute(),
  );

describe('PATCH /auth/me (display name)', () => {
  it('renames the caller, trims and normalises, and every read reflects it', async () => {
    const res = await patchMe(agent.accessToken, { displayName: '  Zoë Nakamura-Søren  ' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.user.displayName).toBe('Zoë Nakamura-Søren');
    expect(res.body.user.id).toBe(agent.userId);

    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(agent.accessToken));
    expect(me.body.user.displayName).toBe('Zoë Nakamura-Søren');

    const members = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/members`)
      .set(bearer(owner.accessToken));
    expect(members.status).toBe(200);
    const row = (members.body.members as { userId: string; displayName: string }[]).find(
      (m) => m.userId === agent.userId,
    );
    expect(row?.displayName).toBe('Zoë Nakamura-Søren');
  });

  it('accepts names in any script, decomposed input is stored NFC', async () => {
    const devanagari = 'हर्ष शुक्ला';
    const r1 = await patchMe(agent.accessToken, { displayName: devanagari });
    expect(r1.status).toBe(200);
    expect(r1.body.user.displayName).toBe(devanagari);
    const r2 = await patchMe(agent.accessToken, { displayName: 'José García' });
    expect(r2.status).toBe(200);
    expect(r2.body.user.displayName).toBe('José García'.normalize('NFC'));
    // Direction marks and zero-width characters are dropped; a joiner inside a word is kept.
    const marked = await patchMe(agent.accessToken, { displayName: '\u200FAli\u200Bce\u200E' });
    expect(marked.status).toBe(200);
    expect(marked.body.user.displayName).toBe('Alice');
    const joined = 'क्\u200Dष';
    const r4 = await patchMe(agent.accessToken, { displayName: `\u200D${joined}\u200C` });
    expect(r4.body.user.displayName).toBe(joined);
    const r3 = await patchMe(agent.accessToken, { displayName: 'x'.repeat(80) });
    expect(r3.status).toBe(200);
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '    '],
    ['81 characters', 'y'.repeat(81)],
    ['a control character', 'Eve\u0007'],
    ['a newline', 'Eve\nAdmin'],
    ['a bidi override', 'Eve‮nimda'],
    ['only zero-width characters', '​​'],
    ['only direction marks', '\u200E\u200F\u061C'],
    ['only punctuation', '---'],
  ])('refuses %s with 400 and leaves the name unchanged', async (_label, displayName) => {
    const before = await request(inst.app).get(`${API}/auth/me`).set(bearer(owner.accessToken));
    const res = await patchMe(owner.accessToken, { displayName });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    const after = await request(inst.app).get(`${API}/auth/me`).set(bearer(owner.accessToken));
    expect(after.body.user.displayName).toBe(before.body.user.displayName);
  });

  it('refuses a non-string, a missing field, and never changes the email', async () => {
    expect((await patchMe(owner.accessToken, { displayName: 42 })).status).toBe(400);
    expect((await patchMe(owner.accessToken, {})).status).toBe(400);
    const res = await patchMe(owner.accessToken, {
      displayName: 'Olivia O.',
      email: 'attacker@example.com',
    });
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(owner.email);
  });

  it('needs a signed-in user: no token, a bad token and an API key get 401', async () => {
    expect(
      (await request(inst.app).patch(`${API}/auth/me`).send({ displayName: 'X' })).status,
    ).toBe(401);
    expect((await patchMe('not-a-token', { displayName: 'X' })).status).toBe(401);
    const key = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
      .set(bearer(owner.accessToken))
      .send({ name: 'integration', scopes: ['tickets.read'] });
    expect(key.status).toBe(201);
    expect((await patchMe(key.body.secret as string, { displayName: 'Robot' })).status).toBe(401);
  });

  it('audits the change without personal data; the same name again is a no-op', async () => {
    const user = await createUser(inst, { displayName: 'Ada Audit' });
    expect((await patchMe(user.accessToken, { displayName: 'Ada Lovelace' })).status).toBe(200);
    const rows = await profileAudits(user.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.target_id).toBe(user.userId);
    expect(rows[0]?.workspace_id).toBeNull();
    const meta = JSON.stringify(rows[0]?.meta);
    expect(meta).toContain('displayName');
    expect(meta).not.toContain('Ada');

    expect((await patchMe(user.accessToken, { displayName: ' Ada Lovelace ' })).status).toBe(200);
    expect(await profileAudits(user.userId)).toHaveLength(1);
  });

  it('streams member.updated to the workspaces of the user only', async () => {
    const ownStream = await openSse(base, owner.workspaceId, owner.accessToken);
    const otherStream = await openSse(base, outsider.workspaceId, outsider.accessToken);
    try {
      expect(ownStream.status).toBe(200);
      await ownStream.waitFor((f) => f.some((x) => x.event === 'ready'));
      await otherStream.waitFor((f) => f.some((x) => x.event === 'ready'));
      const res = await patchMe(agent.accessToken, { displayName: 'Agent Renamed' });
      expect(res.status).toBe(200);
      await ownStream.waitFor((f) => f.some((x) => x.event === 'member.updated'));
      const event = ownStream.events().find((e) => e.type === 'member.updated');
      expect(event?.data).toEqual({ userId: agent.userId, displayName: 'Agent Renamed' });
      // Give a stray event time to arrive before asserting it never does.
      await new Promise((r) => setTimeout(r, 300));
      expect(otherStream.events().some((e) => e.type === 'member.updated')).toBe(false);
    } finally {
      ownStream.close();
      otherStream.close();
    }
  });

  it('caps profile edits per user (429 past the hourly limit)', async () => {
    const limited = startTicketingInstance(stores, {
      limits: { profilePerUser: { windowMs: 60_000, limit: 2 } },
    });
    try {
      const user = await createUser(limited);
      const send = (n: number) =>
        request(limited.app)
          .patch(`${API}/auth/me`)
          .set(bearer(user.accessToken))
          .send({ displayName: `Name ${String(n)}` });
      expect((await send(1)).status).toBe(200);
      expect((await send(2)).status).toBe(200);
      expect((await send(3)).status).toBe(429);
    } finally {
      await limited.api.stop();
    }
  });
});
