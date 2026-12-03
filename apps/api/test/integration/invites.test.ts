/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { invitePreviewResponseSchema } from '@resolve/shared';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MailDeliveryError, type Mailer } from '../../src/infra/mail/mailer.js';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import {
  addMember,
  API,
  bearer,
  createUser,
  PASSWORD,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  tokenFromOutbox,
  uniqueEmail,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';

let stores: Stores;
let inst: Instance;

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores);
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});
beforeEach(async () => {
  await resetDatabase(stores.db);
});

const invite = (actor: TestUser, wsId: string, email: string, role: string) =>
  request(inst.app)
    .post(`${API}/workspaces/${wsId}/invites`)
    .set(bearer(actor.accessToken))
    .send({ email, role });

describe('creating invites', () => {
  it('owner invites; the email carries a single-use link and the invite is listed as pending', async () => {
    const owner = await createUser(inst);
    const email = uniqueEmail('invitee');
    const res = await invite(owner, owner.workspaceId, email.toUpperCase(), 'agent');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      email,
      role: 'agent',
      status: 'pending',
      invitedBy: owner.userId,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/token/i);
    const token = await tokenFromOutbox(inst, 'invite', email);
    const preview = await request(inst.app).post(`${API}/invites/preview`).send({ token });
    expect(invitePreviewResponseSchema.parse(preview.body)).toMatchObject({
      workspaceName: 'Acme Support',
      role: 'agent',
      email,
      accountExists: false,
    });
    const list = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/invites`)
      .set(bearer(owner.accessToken));
    expect(list.body.invites).toHaveLength(1);
  });

  it('admin may invite only roles below admin; agents and viewers cannot invite (RBAC)', async () => {
    const owner = await createUser(inst);
    const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
    const agent = await addMember(inst, owner, owner.workspaceId, 'agent');
    expect((await invite(admin, owner.workspaceId, uniqueEmail(), 'agent')).status).toBe(201);
    for (const r of ['admin', 'owner']) {
      const res = await invite(admin, owner.workspaceId, uniqueEmail(), r);
      expect(res.status).toBe(403);
      expect(res.body.error.reason).toBe('ROLE_NOT_ALLOWED');
    }
    expect((await invite(agent, owner.workspaceId, uniqueEmail(), 'viewer')).status).toBe(403);
    expect((await invite(owner, owner.workspaceId, uniqueEmail(), 'owner')).status).toBe(201);
  });

  it('requires a verified email, rejects existing members, and validates input', async () => {
    const unverified = await createUser(inst, { verify: false });
    const res = await invite(unverified, unverified.workspaceId, uniqueEmail(), 'agent');
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe('EMAIL_NOT_VERIFIED');

    const owner = await createUser(inst);
    const member = await addMember(inst, owner, owner.workspaceId, 'viewer');
    const dup = await invite(owner, owner.workspaceId, member.email, 'agent');
    expect(dup.status).toBe(409);
    expect(dup.body.error.reason).toBe('ALREADY_MEMBER');
    const bad = await invite(owner, owner.workspaceId, 'nope', 'superuser');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual([
      'body.email',
      'body.role',
    ]);
  });

  it('re-inviting the same email revokes the previous link', async () => {
    const owner = await createUser(inst);
    const email = uniqueEmail();
    await invite(owner, owner.workspaceId, email, 'viewer');
    const first = await tokenFromOutbox(inst, 'invite', email);
    await invite(owner, owner.workspaceId, email, 'agent');
    const second = await tokenFromOutbox(inst, 'invite', email);
    const old = await request(inst.app).post(`${API}/invites/preview`).send({ token: first });
    expect(old.body.error.reason).toBe('TOKEN_INVALID');
    expect(
      (await request(inst.app).post(`${API}/invites/preview`).send({ token: second })).body.role,
    ).toBe('agent');
  });

  it('returns 503 and leaves no usable invite when the email cannot be delivered', async () => {
    const failing: Mailer = {
      send: () => Promise.reject(new MailDeliveryError(new Error('smtp down'))),
    };
    const broken = startInstance(stores, { mailer: failing });
    try {
      const owner = await createUser(inst);
      const res = await request(broken.app)
        .post(`${API}/workspaces/${owner.workspaceId}/invites`)
        .set(bearer(owner.accessToken))
        .send({ email: uniqueEmail(), role: 'agent' });
      expect(res.status).toBe(503);
      expect(res.body.error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        reason: 'EMAIL_DELIVERY_FAILED',
      });
      const list = await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}/invites`)
        .set(bearer(owner.accessToken));
      expect(list.body.invites.map((i: { status: string }) => i.status)).toEqual(['revoked']);
    } finally {
      await broken.api.stop();
    }
  });
});

describe('invite quota refunds (re-review 3)', () => {
  it('give the units back to the window they were taken in, not the refund time', async () => {
    const reserved = new Map<string, number | undefined>();
    const refunds: { key: string; now: number | undefined; at: number }[] = [];
    class Recording extends MemoryQuotaStore {
      override async reserve(key: string, windowMs: number, limit: number, now?: number) {
        if (key.startsWith('invite:')) reserved.set(key, now);
        return super.reserve(key, windowMs, limit, now);
      }
      override async refund(key: string, windowMs: number, now?: number) {
        refunds.push({ key, now, at: Date.now() });
        return super.refund(key, windowMs, now);
      }
    }
    const quotas = new Recording();
    // Delivery fails after a while: the refund comes later than the reservation.
    const failing: Mailer = {
      send: () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => {
            reject(new MailDeliveryError(new Error('smtp down')));
          }, 30),
        ),
    };
    const broken = startInstance(stores, { mailer: failing, quotas });
    try {
      const owner = await createUser(inst);
      const res = await request(broken.app)
        .post(`${API}/workspaces/${owner.workspaceId}/invites`)
        .set(bearer(owner.accessToken))
        .send({ email: uniqueEmail(), role: 'agent' });
      expect(res.status).toBe(503);
      const inviteRefunds = refunds.filter((r) => r.key.startsWith('invite:'));
      expect(inviteRefunds.map((r) => r.key).sort()).toEqual([...reserved.keys()].sort());
      for (const r of inviteRefunds) {
        expect(r.now).toBeDefined();
        expect(r.now).toBe(reserved.get(r.key));
        expect(r.at).toBeGreaterThan(r.now ?? Infinity);
      }
    } finally {
      await broken.api.stop();
    }
  });
});

describe('accepting invites', () => {
  it('an existing user accepts with a matching email; the token is single use', async () => {
    const owner = await createUser(inst);
    const invitee = await createUser(inst, { verify: false });
    await invite(owner, owner.workspaceId, invitee.email, 'agent');
    const token = await tokenFromOutbox(inst, 'invite', invitee.email);
    const preview = await request(inst.app).post(`${API}/invites/preview`).send({ token });
    expect(preview.body.accountExists).toBe(true);
    const accept = await request(inst.app)
      .post(`${API}/invites/accept`)
      .set(bearer(invitee.accessToken))
      .send({ token });
    expect(accept.status).toBe(200);
    expect(accept.body).toMatchObject({ role: 'agent', workspace: { id: owner.workspaceId } });
    // Accepting proved the mailbox: the email is now verified.
    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(invitee.accessToken));
    expect(me.body.user.emailVerified).toBe(true);
    expect(me.body.workspaces.map((w: { id: string }) => w.id)).toContain(owner.workspaceId);
    const again = await request(inst.app)
      .post(`${API}/invites/accept`)
      .set(bearer(invitee.accessToken))
      .send({ token });
    expect(again.status).toBe(400);
    expect(again.body.error.reason).toBe('TOKEN_INVALID');
  });

  it('rejects a signed-in user whose email differs from the invite', async () => {
    const owner = await createUser(inst);
    const someoneElse = await createUser(inst);
    const email = uniqueEmail('intended');
    await invite(owner, owner.workspaceId, email, 'admin');
    const token = await tokenFromOutbox(inst, 'invite', email);
    const res = await request(inst.app)
      .post(`${API}/invites/accept`)
      .set(bearer(someoneElse.accessToken))
      .send({ token });
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe('INVITE_EMAIL_MISMATCH');
    expect(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}`)
          .set(bearer(someoneElse.accessToken))
      ).status,
    ).toBe(404);
    // The invite is still usable by the right person.
    expect((await request(inst.app).post(`${API}/invites/preview`).send({ token })).status).toBe(
      200,
    );
  });

  it('a new user accepts, gets a verified account and a session; reuse and existing accounts are rejected', async () => {
    const owner = await createUser(inst);
    const email = uniqueEmail('newbie');
    await invite(owner, owner.workspaceId, email, 'viewer');
    const token = await tokenFromOutbox(inst, 'invite', email);
    const weak = await request(inst.app)
      .post(`${API}/invites/accept-new`)
      .send({ token, displayName: 'N', password: 'short' });
    expect(weak.status).toBe(400);
    const res = await request(inst.app)
      .post(`${API}/invites/accept-new`)
      .send({ token, displayName: 'New Person', password: PASSWORD });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ email, emailVerified: true });
    expect(res.headers['set-cookie']).toBeDefined();
    const reuse = await request(inst.app)
      .post(`${API}/invites/accept-new`)
      .send({ token, displayName: 'Again', password: PASSWORD });
    expect(reuse.body.error.reason).toBe('TOKEN_INVALID');

    const existing = await createUser(inst);
    await invite(owner, owner.workspaceId, existing.email, 'agent');
    const t2 = await tokenFromOutbox(inst, 'invite', existing.email);
    const conflict = await request(inst.app)
      .post(`${API}/invites/accept-new`)
      .send({ token: t2, displayName: 'Hijack', password: 'attacker passphrase' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.reason).toBe('ACCOUNT_EXISTS');
  });

  it('expired and revoked invites are rejected; revoking an accepted invite conflicts', async () => {
    const owner = await createUser(inst);
    const e1 = uniqueEmail();
    await invite(owner, owner.workspaceId, e1, 'agent');
    const expired = await tokenFromOutbox(inst, 'invite', e1);
    await runAsSystem('test fixture', () =>
      sql`update invites set expires_at = utc_timestamp(3) - interval 1 second where email = ${e1}`.execute(
        stores.db,
      ),
    );
    expect(
      (await request(inst.app).post(`${API}/invites/preview`).send({ token: expired })).body.error
        .reason,
    ).toBe('TOKEN_INVALID');

    const e2 = uniqueEmail();
    const created = await invite(owner, owner.workspaceId, e2, 'agent');
    const revokedToken = await tokenFromOutbox(inst, 'invite', e2);
    const revoke = await request(inst.app)
      .delete(`${API}/workspaces/${owner.workspaceId}/invites/${created.body.id as string}`)
      .set(bearer(owner.accessToken));
    expect(revoke.status).toBe(204);
    const accept = await request(inst.app)
      .post(`${API}/invites/accept-new`)
      .send({ token: revokedToken, displayName: 'Late', password: PASSWORD });
    expect(accept.body.error.reason).toBe('TOKEN_INVALID');

    const member = await addMember(inst, owner, owner.workspaceId, 'viewer');
    const invites = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/invites`)
      .set(bearer(owner.accessToken));
    const accepted = (invites.body.invites as { id: string; email: string }[]).find(
      (i) => i.email === member.email,
    );
    const conflict = await request(inst.app)
      .delete(`${API}/workspaces/${owner.workspaceId}/invites/${accepted?.id ?? ''}`)
      .set(bearer(owner.accessToken));
    expect(conflict.status).toBe(409);
  });

  it('invites of a deleted workspace stop working', async () => {
    const owner = await createUser(inst);
    const email = uniqueEmail();
    await invite(owner, owner.workspaceId, email, 'agent');
    const token = await tokenFromOutbox(inst, 'invite', email);
    const slug = (
      await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}`)
        .set(bearer(owner.accessToken))
    ).body.slug as string;
    await request(inst.app)
      .delete(`${API}/workspaces/${owner.workspaceId}`)
      .set(bearer(owner.accessToken))
      .send({ confirmSlug: slug, password: PASSWORD });
    expect(
      (await request(inst.app).post(`${API}/invites/preview`).send({ token })).body.error.reason,
    ).toBe('TOKEN_INVALID');
  });

  it('cross-tenant: an admin of B cannot list or revoke A invites (XT)', async () => {
    const a = await createUser(inst);
    const b = await createUser(inst);
    const created = await invite(a, a.workspaceId, uniqueEmail(), 'agent');
    expect(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${a.workspaceId}/invites`)
          .set(bearer(b.accessToken))
      ).status,
    ).toBe(404);
    expect(
      (
        await request(inst.app)
          .delete(`${API}/workspaces/${a.workspaceId}/invites/${created.body.id as string}`)
          .set(bearer(b.accessToken))
      ).status,
    ).toBe(404);
    // A's invite id under B's own workspace path: not found there either.
    expect(
      (
        await request(inst.app)
          .delete(`${API}/workspaces/${b.workspaceId}/invites/${created.body.id as string}`)
          .set(bearer(b.accessToken))
      ).status,
    ).toBe(404);
    const stillPending = await request(inst.app)
      .get(`${API}/workspaces/${a.workspaceId}/invites`)
      .set(bearer(a.accessToken));
    expect(stillPending.body.invites[0].status).toBe('pending');
  });
});
