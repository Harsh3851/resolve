/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { PasswordHasher } from '../../src/infra/security/passwords.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { TABLE_SCOPES } from '../../src/infra/mysql/tenant-guard.js';
import { MAX_OWNED_WORKSPACES } from '../../src/modules/workspaces/service.js';
import {
  addMember,
  API,
  bearer,
  cookieHeader,
  createUser,
  FAST_ARGON2,
  login,
  ORIGIN,
  PASSWORD,
  readOutbox,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  tokenFromOutbox,
  UA,
  uniqueEmail,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';

/** Phase 2 security review fixes (docs/reviews/phase-2.md). */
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

async function withInstance(
  opts: Parameters<typeof startInstance>[1],
  fn: (i: Instance) => Promise<void>,
): Promise<void> {
  const i = startInstance(stores, opts);
  try {
    await fn(i);
  } finally {
    await i.api.stop();
  }
}

const invite = (i: Instance, t: TestUser, email: string, role = 'agent') =>
  request(i.app)
    .post(`${API}/workspaces/${t.workspaceId}/invites`)
    .set(bearer(t.accessToken))
    .send({ email, role });

async function createKey(i: Instance, t: TestUser, wsId = t.workspaceId) {
  return request(i.app)
    .post(`${API}/workspaces/${wsId}/api-keys`)
    .set(bearer(t.accessToken))
    .send({ name: 'k', scopes: ['workspace.read', 'members.read'] });
}

describe('H1: invite and mail abuse', () => {
  it('caps invites per sender (lower for new accounts) and per workspace: N+1 is 429', async () => {
    await withInstance(
      { inviteLimits: { perSenderHour: 3, newSenderHour: 2, perWorkspaceDay: 4 } },
      async (i) => {
        const owner = await createUser(i);
        // The account is minutes old: the new-sender limit (2/h) applies.
        expect((await invite(i, owner, uniqueEmail())).status).toBe(201);
        expect((await invite(i, owner, uniqueEmail())).status).toBe(201);
        const third = await invite(i, owner, uniqueEmail());
        expect(third.status).toBe(429);
        expect(third.body.error.code).toBe('RATE_LIMITED');
        // Age the account: the normal sender limit (3/h) applies, then the workspace cap (4/day).
        await runAsSystem('test fixture', () =>
          sql`update users set created_at = created_at - interval 2 day where id = ${owner.userId}`.execute(
            stores.db,
          ),
        );
        expect((await invite(i, owner, uniqueEmail())).status).toBe(201);
        expect((await invite(i, owner, uniqueEmail())).status).toBe(429);
      },
    );
  });

  it('caps mail per recipient across senders and mail types; refused invites are revoked', async () => {
    await withInstance({}, async (i) => {
      const victim = uniqueEmail('victim');
      const senders = [await createUser(i), await createUser(i), await createUser(i)];
      for (const s of senders) expect((await invite(i, s, victim)).status).toBe(201);
      const attacker = await createUser(i);
      const fourth = await invite(i, attacker, victim);
      expect(fourth.status).toBe(429);
      const list = await request(i.app)
        .get(`${API}/workspaces/${attacker.workspaceId}/invites`)
        .set(bearer(attacker.accessToken));
      expect(list.body.invites.map((x: { status: string }) => x.status)).toEqual(['revoked']);
      // Notices are capped, but the recipient's own verification mail has its own bucket (RM1).
      const signup = await request(i.app)
        .post(`${API}/auth/signup`)
        .send({ email: victim, password: PASSWORD, displayName: 'V', workspaceName: 'W' });
      expect(signup.status).toBe(202);
      await i.api.background.drain();
      const tags = readOutbox(i.outbox)
        .filter((m) => m.to === victim)
        .map((m) => m.tag);
      expect(tags).toEqual(['invite', 'invite', 'invite', 'verify_email']);
    });
  });

  it('reserves part of the daily budget for verification and reset mail', async () => {
    await withInstance(
      {
        quotas: new MemoryQuotaStore(),
        // The new-account verification slice is a hard partition (Phase 3 re-review RH1).
        mailLimits: { dailyBudget: 5, priorityReserve: 2, replyReserve: 0, newAccountVerifyDay: 1 },
      },
      async (i) => {
        // Non-priority = budget - reserve = 3: the new-account verify mail takes its slice of 1,
        // invites the rest.
        const owner = await createUser(i);
        expect((await invite(i, owner, uniqueEmail())).status).toBe(201);
        expect((await invite(i, owner, uniqueEmail())).status).toBe(201);
        const blocked = await invite(i, owner, uniqueEmail());
        expect(blocked.status).toBe(503);
        expect(blocked.body.error.reason).toBe('EMAIL_DELIVERY_FAILED');
        // A reset mail (priority) still goes out from the reserve.
        await request(i.app).post(`${API}/auth/password/forgot`).send({ email: owner.email });
        await i.api.background.drain();
        expect(readOutbox(i.outbox).filter((m) => m.tag === 'reset_password')).toHaveLength(1);
      },
    );
  });

  it('keeps attacker text out of the subject and defangs it in the body', async () => {
    const owner = await createUser(inst, {
      workspaceName: 'Security alert: verify at http://evil.example/login',
      displayName: 'IT Helpdesk www.evil.example',
    });
    const email = uniqueEmail();
    expect((await invite(inst, owner, email)).status).toBe(201);
    await inst.api.background.drain();
    const mail = readOutbox(inst.outbox).find((m) => m.tag === 'invite' && m.to === email);
    expect(mail?.subject).toBe('You have been invited to a workspace on Resolve');
    expect(mail?.text).not.toMatch(/http:\/\/evil|evil\.example|www\.evil/);
    expect(mail?.text).toContain('evil[.]example');
  });
});

describe('M1: pre-account takeover', () => {
  it('unverified accounts cannot mint API keys or extra workspaces', async () => {
    const user = await createUser(inst, { verify: false });
    const key = await createKey(inst, user);
    expect(key.status).toBe(403);
    expect(key.body.error.reason).toBe('EMAIL_NOT_VERIFIED');
    const ws = await request(inst.app)
      .post(`${API}/workspaces`)
      .set(bearer(user.accessToken))
      .send({ name: 'Second' });
    expect(ws.status).toBe(403);
  });

  it('a password reset revokes every session and every API key of the account', async () => {
    // The hijacker signed up with the victim's address, and the victim clicked "verify".
    const account = await createUser(inst);
    const key = await createKey(inst, account);
    expect(key.status).toBe(201);
    const secret = key.body.secret as string;
    const get = () =>
      request(inst.app).get(`${API}/workspaces/${account.workspaceId}/members`).set(bearer(secret));
    expect((await get()).status).toBe(200);
    // The real owner recovers the account.
    await request(inst.app).post(`${API}/auth/password/forgot`).send({ email: account.email });
    const token = await tokenFromOutbox(inst, 'reset_password', account.email);
    const reset = await request(inst.app)
      .post(`${API}/auth/password/reset`)
      .send({ token, password: 'the owner takes it back' });
    expect(reset.status).toBe(204);
    expect((await get()).status).toBe(401);
    expect(
      (await request(inst.app).get(`${API}/auth/me`).set(bearer(account.accessToken))).status,
    ).toBe(401);
    const audit = await runAsSystem('test assertion', () =>
      sql<{ n: number }>`select count(*) as n from audit_logs where action = 'api_key.revoked'
        and json_extract(meta, '$.reason') = 'password_reset'`.execute(stores.db),
    );
    expect(Number(audit.rows[0]?.n)).toBe(1);
  });
});

describe('M2: API keys of departing members', () => {
  it('removal, leaving and demotion below admin revoke the keys the member minted', async () => {
    const owner = await createUser(inst);
    const cases: ['remove' | 'leave' | 'demote', TestUser][] = [];
    for (const how of ['remove', 'leave', 'demote'] as const) {
      cases.push([how, await addMember(inst, owner, owner.workspaceId, 'admin')]);
    }
    for (const [how, admin] of cases) {
      const key = await createKey(inst, admin, owner.workspaceId);
      expect(key.status).toBe(201);
      const secret = key.body.secret as string;
      if (how === 'remove') {
        await request(inst.app)
          .delete(`${API}/workspaces/${owner.workspaceId}/members/${admin.userId}`)
          .set(bearer(owner.accessToken));
      } else if (how === 'leave') {
        await request(inst.app)
          .post(`${API}/workspaces/${owner.workspaceId}/leave`)
          .set(bearer(admin.accessToken));
      } else {
        await request(inst.app)
          .patch(`${API}/workspaces/${owner.workspaceId}/members/${admin.userId}`)
          .set(bearer(owner.accessToken))
          .send({ role: 'agent' });
      }
      const res = await request(inst.app)
        .get(`${API}/workspaces/${owner.workspaceId}`)
        .set(bearer(secret));
      expect(res.status, how).toBe(401);
    }
    // The owner's own key is untouched.
    const ownerKey = await createKey(inst, owner);
    expect(
      (
        await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}`)
          .set(bearer(ownerKey.body.secret as string))
      ).status,
    ).toBe(200);
  });
});

describe('M3: lockout does not deny the owner on a known network', () => {
  it('sprayed failures lock the account elsewhere, but not on a network it signed in from', async () => {
    await withInstance(
      { trustProxy: true, limits: { loginPerAccount: { windowMs: 60_000, limit: 3 } } },
      async (i) => {
        const user = await createUser(i);
        const from = (ip: string, password: string) =>
          request(i.app)
            .post(`${API}/auth/login`)
            .set('X-Forwarded-For', ip)
            .send({ email: user.email, password });
        expect((await from('198.51.100.20', PASSWORD)).status).toBe(200); // owner's network
        for (let n = 0; n < 3; n++) {
          expect((await from(`203.0.113.${String(n + 1)}`, 'wrong password!!')).status).toBe(401);
        }
        expect((await from('192.0.2.77', PASSWORD)).status).toBe(429); // unknown network: locked
        expect((await from('198.51.100.21', PASSWORD)).status).toBe(200); // same /24 as before
      },
    );
  });
});

describe('M4: reset links survive re-requests', () => {
  it('a new request never invalidates an outstanding link, and live links per account are capped', async () => {
    const user = await createUser(inst);
    const forgot = () =>
      request(inst.app).post(`${API}/auth/password/forgot`).send({ email: user.email });
    await forgot();
    const first = await tokenFromOutbox(inst, 'reset_password', user.email);
    await forgot();
    await forgot();
    await forgot(); // fourth request: capped (3 live), dropped silently
    expect((await forgot()).status).toBe(202);
    await inst.api.background.drain();
    expect(
      readOutbox(inst.outbox).filter((m) => m.tag === 'reset_password' && m.to === user.email),
    ).toHaveLength(3); // three live links, each mailed; the fourth request was dropped
    const ok = await request(inst.app)
      .post(`${API}/auth/password/reset`)
      .send({ token: first, password: 'first link still works' });
    expect(ok.status).toBe(204);
  });
});

describe('M5: argon2 work is bounded and spent only on valid reset tokens', () => {
  it('an invalid reset token is rejected without hashing the new password', async () => {
    const hasher = new PasswordHasher(FAST_ARGON2);
    let hashes = 0;
    const original = hasher.hash.bind(hasher);
    hasher.hash = (pw: string) => {
      hashes++;
      return original(pw);
    };
    await withInstance({ passwords: hasher }, async (i) => {
      const before = hashes;
      const res = await request(i.app)
        .post(`${API}/auth/password/reset`)
        .send({ token: 'A'.repeat(43), password: 'a brand new passphrase' });
      expect(res.status).toBe(400);
      expect(hashes).toBe(before);
    });
  });

  it('returns 503 with Retry-After when the hashing queue is saturated', async () => {
    await withInstance(
      { passwords: new PasswordHasher(FAST_ARGON2, 1, { maxQueue: 0 }) },
      async (i) => {
        const user = await createUser(i).catch(() => undefined);
        const attempts = await Promise.all(
          Array.from({ length: 6 }, () =>
            request(i.app)
              .post(`${API}/auth/login`)
              .send({ email: user?.email ?? uniqueEmail(), password: PASSWORD }),
          ),
        );
        const busy = attempts.filter((r) => r.status === 503);
        expect(busy.length).toBeGreaterThan(0);
        expect(busy[0]?.headers['retry-after']).toBe('5');
        expect(busy[0]?.body.error.code).toBe('SERVICE_UNAVAILABLE');
      },
    );
  });
});

describe('lows', () => {
  it('L3: duplicate refresh cookies are refused and cleared', async () => {
    const user = await createUser(inst);
    const res = await request(inst.app)
      .post(`${API}/auth/refresh`)
      .set('Origin', ORIGIN)
      .set('User-Agent', UA)
      .set('Cookie', `__Secure-rs_rt=planted; ${cookieHeader(user.cookies)}`)
      .set('X-CSRF-Token', user.cookies.csrf);
    expect(res.status).toBe(400);
    expect(String(res.headers['set-cookie'])).toMatch(/__Secure-rs_rt=;/);
  });

  it('L4: at most MAX_OWNED_WORKSPACES (3) owned workspaces', async () => {
    const user = await createUser(inst);
    for (let n = 2; n <= MAX_OWNED_WORKSPACES; n++) {
      const r = await request(inst.app)
        .post(`${API}/workspaces`)
        .set(bearer(user.accessToken))
        .send({ name: `Desk ${String(n)}` });
      expect(r.status).toBe(201);
    }
    const over = await request(inst.app)
      .post(`${API}/workspaces`)
      .set(bearer(user.accessToken))
      .send({ name: 'One too many' });
    expect(over.status).toBe(409);
    expect(over.body.error.reason).toBe('WORKSPACE_LIMIT_REACHED');
    // A soft-deleted workspace still counts until it is purged (its data is kept and charged):
    // delete and recreate does not lift the cap (review M3).
    const ws = await request(inst.app)
      .get(`${API}/workspaces/${user.workspaceId}`)
      .set(bearer(user.accessToken));
    const del = await request(inst.app)
      .delete(`${API}/workspaces/${user.workspaceId}`)
      .set(bearer(user.accessToken))
      .send({ confirmSlug: (ws.body as { slug: string }).slug, password: PASSWORD });
    expect(del.status).toBe(204);
    const again = await request(inst.app)
      .post(`${API}/workspaces`)
      .set(bearer(user.accessToken))
      .send({ name: 'Recreated' });
    expect(again.status).toBe(409);
    expect(again.body.error.reason).toBe('WORKSPACE_LIMIT_REACHED');
  });

  it('L5: an admin cannot revoke an invitation for a role above their own', async () => {
    const owner = await createUser(inst);
    const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
    const ownerInvite = await invite(inst, owner, uniqueEmail(), 'owner');
    const res = await request(inst.app)
      .delete(`${API}/workspaces/${owner.workspaceId}/invites/${ownerInvite.body.id as string}`)
      .set(bearer(admin.accessToken));
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe('ROLE_NOT_ALLOWED');
  });

  it('L6: failed re-authentication on workspace delete is audited', async () => {
    const owner = await createUser(inst);
    await request(inst.app)
      .delete(`${API}/workspaces/${owner.workspaceId}`)
      .set(bearer(owner.accessToken))
      .send({ confirmSlug: 'acme-support', password: 'not the password' });
    const audit = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/audit-logs?action=auth.login_failed`)
      .set(bearer(owner.accessToken));
    expect(audit.body.entries[0]).toMatchObject({ meta: { during: 'workspace_delete' } });
  });

  it('L7: changing the password kills outstanding reset links', async () => {
    const user = await createUser(inst);
    await request(inst.app).post(`${API}/auth/password/forgot`).send({ email: user.email });
    const token = await tokenFromOutbox(inst, 'reset_password', user.email);
    await request(inst.app)
      .post(`${API}/auth/password/change`)
      .set(bearer(user.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: 'a changed passphrase' });
    const res = await request(inst.app)
      .post(`${API}/auth/password/reset`)
      .send({ token, password: 'late reset link' });
    expect(res.body.error.reason).toBe('TOKEN_INVALID');
  });

  it('L8: composed and decomposed spellings of a password both verify', async () => {
    const email = uniqueEmail();
    const composed = 'café au lait passphrase';
    await request(inst.app)
      .post(`${API}/auth/signup`)
      .send({ email, password: composed, displayName: 'C', workspaceName: 'W' });
    await inst.api.background.drain();
    await login(inst, email, 'café au lait passphrase');
  });

  it('L9: live sessions per user are capped at 50 (oldest revoked)', async () => {
    const user = await createUser(inst);
    await runAsSystem('test fixture', async () => {
      const now = Date.now();
      for (let n = 0; n < 50; n++) {
        await sql`insert into refresh_tokens (id, user_id, family_id, family_created_at, token_hash,
          expires_at, created_at) values (${`01JF${String(n).padStart(22, '0')}`}, ${user.userId},
          ${`01JG${String(n).padStart(22, '0')}`}, utc_timestamp(3), unhex(sha2(${`t${String(n)}${String(now)}`}, 256)),
          utc_timestamp(3) + interval 1 day, utc_timestamp(3) - interval 1 hour)`.execute(
          stores.db,
        );
      }
    });
    await login(inst, user.email);
    const live = await runAsSystem('test assertion', () =>
      sql<{ n: number }>`select count(distinct family_id) as n from refresh_tokens
        where user_id = ${user.userId} and revoked_at is null`.execute(stores.db),
    );
    expect(Number(live.rows[0]?.n)).toBe(50);
  });

  it('L12: every table in the schema is classified in the tenant guard registry', async () => {
    const r = await runAsSystem('test introspection', () =>
      sql<{ name: string }>`select table_name as name from information_schema.tables
        where table_schema = database() and table_name not like 'zz\\_%'`.execute(stores.db),
    );
    const unclassified = r.rows.map((x) => x.name).filter((t) => !(t in TABLE_SCOPES));
    expect(unclassified).toEqual([]);
  });
});
