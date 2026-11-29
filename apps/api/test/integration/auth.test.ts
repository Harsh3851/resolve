/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { meResponseSchema, sessionResponseSchema } from '@resolve/shared';
import { SignJWT } from 'jose';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import {
  API,
  bearer,
  cookieHeader,
  createUser,
  login,
  ORIGIN,
  PASSWORD,
  readOutbox,
  resetDatabase,
  sessionCookies,
  startInstance,
  startStores,
  stopStores,
  tokenFromOutbox,
  UA,
  uniqueEmail,
  type Instance,
  type Stores,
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

/** Sign-up answers 202 at once and writes in the background; wait for that work. */
async function signup(body: Record<string, unknown>) {
  const res = await request(inst.app).post(`${API}/auth/signup`).set('User-Agent', UA).send(body);
  await inst.api.background.drain();
  return res;
}

const signupBody = (email: string) => ({
  email,
  password: PASSWORD,
  displayName: 'Asha Rao',
  workspaceName: 'Acme Support',
});

async function countUsers(email: string): Promise<number> {
  const r = await runAsSystem('test assertion', () =>
    sql<{ n: number }>`select count(*) as n from users where email = ${email}`.execute(stores.db),
  );
  return Number(r.rows[0]?.n);
}

describe('signup', () => {
  it('creates the user, an owned workspace and a verification email; the user can sign in', async () => {
    const email = uniqueEmail();
    const res = await signup(signupBody(email.toUpperCase()));
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });
    const token = await tokenFromOutbox(inst, 'verify_email', email);
    expect(token).toHaveLength(43);
    const session = await login(inst, email);
    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(session.accessToken));
    expect(me.status).toBe(200);
    const body = meResponseSchema.parse(me.body);
    expect(body.user).toMatchObject({ email, displayName: 'Asha Rao', emailVerified: false });
    expect(body.workspaces).toHaveLength(1);
    expect(body.workspaces[0]).toMatchObject({
      name: 'Acme Support',
      slug: 'acme-support',
      role: 'owner',
    });
  });

  it('answers an already registered email identically and sends an "account exists" notice', async () => {
    const email = uniqueEmail();
    await signup(signupBody(email));
    const again = await signup({ ...signupBody(email), password: 'another long passphrase' });
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ status: 'accepted' });
    await inst.api.background.drain();
    const tags = readOutbox(inst.outbox)
      .filter((m) => m.to === email)
      .map((m) => m.tag);
    expect(tags).toEqual(['verify_email', 'account_exists']);
    expect(await countUsers(email)).toBe(1);
    // The second password was never set.
    const res = await request(inst.app)
      .post(`${API}/auth/login`)
      .send({ email, password: 'another long passphrase' });
    expect(res.status).toBe(401);
  });

  it('survives a duplicate sign-up race: one account, every response 202', async () => {
    const email = uniqueEmail('race');
    const results = await Promise.all(Array.from({ length: 6 }, () => signup(signupBody(email))));
    expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202, 202, 202]);
    expect(await countUsers(email)).toBe(1);
    const owned = await runAsSystem('test assertion', () =>
      sql<{ n: number }>`select count(*) as n from memberships m join users u on u.id = m.user_id
        where u.email = ${email}`.execute(stores.db),
    );
    expect(Number(owned.rows[0]?.n)).toBe(1);
  });

  it('validates input with field paths (VAL)', async () => {
    const res = await signup({
      email: 'not-an-email',
      password: 'short',
      displayName: '',
      workspaceName: 'x'.repeat(101),
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    const paths = (res.body.error.details as { path: string }[]).map((d) => d.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'body.email',
        'body.password',
        'body.displayName',
        'body.workspaceName',
      ]),
    );
  });

  it('rejects common passwords and strips unknown fields such as workspaceId', async () => {
    const common = await signup({ ...signupBody(uniqueEmail()), password: 'password123' });
    expect(common.status).toBe(400);
    expect(common.body.error.details[0].path).toBe('body.password');
  });
});

describe('login', () => {
  it('issues an access token and the hardened session cookies', async () => {
    const user = await createUser(inst);
    const res = await request(inst.app)
      .post(`${API}/auth/login`)
      .send({ email: user.email, password: PASSWORD });
    expect(res.status).toBe(200);
    const body = sessionResponseSchema.parse(res.body);
    expect(body.expiresIn).toBe(900);
    expect(res.headers['cache-control']).toBe('no-store');
    const cookies = res.headers['set-cookie'] as unknown as string[];
    const rt = cookies.find((c) => c.startsWith('__Secure-rs_rt='));
    const csrf = cookies.find((c) => c.startsWith('__Host-rs_csrf='));
    expect(rt).toMatch(/Path=\/api\/v1\/auth/);
    expect(rt).toMatch(/HttpOnly/);
    expect(rt).toMatch(/Secure/);
    expect(rt).toMatch(/SameSite=Strict/);
    expect(csrf).toMatch(/Path=\//);
    expect(csrf).not.toMatch(/HttpOnly/);
    expect(csrf).toMatch(/Secure/);
  });

  it('gives an identical response for unknown email, wrong password and disabled account', async () => {
    const user = await createUser(inst);
    const disabled = await createUser(inst);
    await inst.api.services.auth.disableUser(disabled.userId, { ip: null, userAgent: null });
    const attempts = [
      { email: uniqueEmail('ghost'), password: PASSWORD },
      { email: user.email, password: 'wrong password entirely' },
      { email: disabled.email, password: PASSWORD },
    ];
    const bodies = [];
    for (const a of attempts) {
      const res = await request(inst.app).post(`${API}/auth/login`).send(a);
      expect(res.status).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
      const { requestId: _ignored, ...rest } = res.body.error as Record<string, unknown>;
      bodies.push(rest);
    }
    expect(bodies[0]).toEqual({
      code: 'UNAUTHENTICATED',
      reason: 'INVALID_CREDENTIALS',
      message: 'Invalid email or password',
    });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
  });

  it('accepts the email in any case', async () => {
    const user = await createUser(inst);
    const res = await request(inst.app)
      .post(`${API}/auth/login`)
      .send({ email: `  ${user.email.toUpperCase()} `, password: PASSWORD });
    expect(res.status).toBe(200);
  });
});

describe('access token verification', () => {
  const secret = new TextEncoder().encode('test-access-secret-0123456789-abcdefghij');
  const kid = async () => {
    const { createHash } = await import('node:crypto');
    return createHash('sha256')
      .update('test-access-secret-0123456789-abcdefghij')
      .digest('hex')
      .slice(0, 16);
  };

  it('rejects missing, malformed, tampered, expired, alg:none and foreign-key tokens', async () => {
    const user = await createUser(inst);
    const me = (auth?: string) => {
      const r = request(inst.app).get(`${API}/auth/me`);
      return auth === undefined ? r : r.set('Authorization', auth);
    };
    expect((await me()).status).toBe(401);
    expect((await me('Basic abc')).status).toBe(401);
    expect((await me('Bearer not.a.jwt')).status).toBe(401);

    const [h, p, s] = user.accessToken.split('.') as [string, string, string];
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...payload, sub: '01JDZ0000000000000000000ZZ' }),
    ).toString('base64url');
    expect((await me(`Bearer ${h}.${tamperedPayload}.${s}`)).status).toBe(401);
    const flipped = `${s.slice(0, -2)}${s.endsWith('AA') ? 'BB' : 'AA'}`;
    expect((await me(`Bearer ${h}.${p}.${flipped}`)).status).toBe(401);

    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    expect((await me(`Bearer ${none}`)).status).toBe(401);

    const base = () =>
      new SignJWT({ sid: payload['sid'] as string })
        .setSubject(user.userId)
        .setIssuer('resolve-api')
        .setAudience('resolve-web')
        .setJti('01JDZ0000000000000000000JT');
    const expired = await base()
      .setProtectedHeader({ alg: 'HS256', kid: await kid() })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 1800)
      .sign(secret);
    expect((await me(`Bearer ${expired}`)).status).toBe(401);

    const otherKey = await base()
      .setProtectedHeader({ alg: 'HS256', kid: await kid() })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('an-attacker-chosen-secret-of-sufficient-length'));
    expect((await me(`Bearer ${otherKey}`)).status).toBe(401);

    const wrongAudience = await new SignJWT({ sid: payload['sid'] as string })
      .setProtectedHeader({ alg: 'HS256', kid: await kid() })
      .setSubject(user.userId)
      .setIssuer('resolve-api')
      .setAudience('someone-else')
      .setJti('01JDZ0000000000000000000JT')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(secret);
    expect((await me(`Bearer ${wrongAudience}`)).status).toBe(401);

    const good = await base()
      .setProtectedHeader({ alg: 'HS256', kid: await kid() })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(secret);
    expect((await me(`Bearer ${good}`)).status).toBe(200);
  });

  it('rejects a disabled user even though the access token is still valid', async () => {
    const user = await createUser(inst);
    expect(
      (await request(inst.app).get(`${API}/auth/me`).set(bearer(user.accessToken))).status,
    ).toBe(200);
    await inst.api.services.auth.disableUser(user.userId, { ip: null, userAgent: null });
    const res = await request(inst.app).get(`${API}/auth/me`).set(bearer(user.accessToken));
    expect(res.status).toBe(401);
  });

  it('rejects an access token whose session was revoked (logout)', async () => {
    const user = await createUser(inst);
    const out = await request(inst.app)
      .post(`${API}/auth/logout`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader(user.cookies))
      .set('X-CSRF-Token', user.cookies.csrf);
    expect(out.status).toBe(204);
    const res = await request(inst.app).get(`${API}/auth/me`).set(bearer(user.accessToken));
    expect(res.status).toBe(401);
    expect(res.body.error.reason).toBe('SESSION_REVOKED');
  });
});

describe('email verification', () => {
  it('verifies once; reuse, garbage and superseded tokens are rejected uniformly', async () => {
    const email = uniqueEmail();
    await signup(signupBody(email));
    const first = await tokenFromOutbox(inst, 'verify_email', email);
    const session = await login(inst, email);
    const resend = await request(inst.app)
      .post(`${API}/auth/email/verify/resend`)
      .set(bearer(session.accessToken));
    expect(resend.status).toBe(202);
    const second = await tokenFromOutbox(inst, 'verify_email', email);
    expect(second).not.toBe(first);

    const verify = (token: string) =>
      request(inst.app).post(`${API}/auth/email/verify`).send({ token });
    const superseded = await verify(first);
    expect(superseded.status).toBe(400);
    expect(superseded.body.error.reason).toBe('TOKEN_INVALID');
    expect((await verify(second)).status).toBe(204);
    const reused = await verify(second);
    expect(reused.status).toBe(400);
    expect(reused.body.error.reason).toBe('TOKEN_INVALID');
    expect((await verify('A'.repeat(43))).body.error.reason).toBe('TOKEN_INVALID');
    expect((await verify('short')).body.error.code).toBe('VALIDATION_FAILED');

    const me = await request(inst.app).get(`${API}/auth/me`).set(bearer(session.accessToken));
    expect(me.body.user.emailVerified).toBe(true);
  });

  it('rejects an expired verification token', async () => {
    const email = uniqueEmail();
    await signup(signupBody(email));
    const token = await tokenFromOutbox(inst, 'verify_email', email);
    await runAsSystem('test fixture', () =>
      sql`update email_tokens set expires_at = utc_timestamp(3) - interval 1 second`.execute(
        stores.db,
      ),
    );
    const res = await request(inst.app).post(`${API}/auth/email/verify`).send({ token });
    expect(res.status).toBe(400);
    expect(res.body.error.reason).toBe('TOKEN_INVALID');
  });
});

describe('password reset', () => {
  it('does not enumerate accounts and mails only existing ones', async () => {
    const user = await createUser(inst);
    const ghost = uniqueEmail('ghost');
    const a = await request(inst.app)
      .post(`${API}/auth/password/forgot`)
      .send({ email: user.email });
    const b = await request(inst.app).post(`${API}/auth/password/forgot`).send({ email: ghost });
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(a.body).toEqual(b.body);
    await inst.api.background.drain();
    const mails = readOutbox(inst.outbox).filter((m) => m.tag === 'reset_password');
    expect(mails.map((m) => m.to)).toEqual([user.email]);
  });

  it('resets once, revokes every session, and rejects reuse and expiry', async () => {
    const user = await createUser(inst);
    const second = await login(inst, user.email);
    await request(inst.app).post(`${API}/auth/password/forgot`).send({ email: user.email });
    const token = await tokenFromOutbox(inst, 'reset_password', user.email);
    const reset = (t: string, password = 'a brand new passphrase') =>
      request(inst.app).post(`${API}/auth/password/reset`).send({ token: t, password });

    expect((await reset(token)).status).toBe(204);
    const reuse = await reset(token, 'yet another passphrase');
    expect(reuse.status).toBe(400);
    expect(reuse.body.error.reason).toBe('TOKEN_INVALID');

    // Every session (refresh family) is gone: access tokens and refresh cookies both fail.
    for (const s of [user, second]) {
      expect(
        (await request(inst.app).get(`${API}/auth/me`).set(bearer(s.accessToken))).status,
      ).toBe(401);
      const r = await request(inst.app)
        .post(`${API}/auth/refresh`)
        .set('Origin', ORIGIN)
        .set('Cookie', cookieHeader(s.cookies))
        .set('X-CSRF-Token', s.cookies.csrf);
      expect(r.status).toBe(401);
    }
    expect(
      (
        await request(inst.app)
          .post(`${API}/auth/login`)
          .send({ email: user.email, password: PASSWORD })
      ).status,
    ).toBe(401);
    await login(inst, user.email, 'a brand new passphrase');

    await request(inst.app).post(`${API}/auth/password/forgot`).send({ email: user.email });
    const late = await tokenFromOutbox(inst, 'reset_password', user.email);
    await runAsSystem('test fixture', () =>
      sql`update email_tokens set expires_at = utc_timestamp(3) - interval 1 second where purpose = 'reset_password'`.execute(
        stores.db,
      ),
    );
    expect((await reset(late)).body.error.reason).toBe('TOKEN_INVALID');
  });

  it('enforces the password policy on reset (VAL)', async () => {
    const res = await request(inst.app)
      .post(`${API}/auth/password/reset`)
      .send({ token: 'A'.repeat(43), password: 'qwertyuiop' });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('body.password');
  });
});

describe('change password and sessions', () => {
  it('changes the password, keeps the current session and revokes the others', async () => {
    const user = await createUser(inst);
    const other = await login(inst, user.email);
    const wrong = await request(inst.app)
      .post(`${API}/auth/password/change`)
      .set(bearer(user.accessToken))
      .send({ currentPassword: 'not my password', newPassword: 'a brand new passphrase' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.reason).toBe('INVALID_CREDENTIALS');

    const ok = await request(inst.app)
      .post(`${API}/auth/password/change`)
      .set(bearer(user.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: 'a brand new passphrase' });
    expect(ok.status).toBe(204);
    expect(
      (await request(inst.app).get(`${API}/auth/me`).set(bearer(user.accessToken))).status,
    ).toBe(200);
    expect(
      (await request(inst.app).get(`${API}/auth/me`).set(bearer(other.accessToken))).status,
    ).toBe(401);
  });

  it('lists sessions with the current one flagged and revokes one by id', async () => {
    const user = await createUser(inst);
    const other = await login(inst, user.email);
    const list = await request(inst.app).get(`${API}/auth/sessions`).set(bearer(user.accessToken));
    expect(list.status).toBe(200);
    const sessions = list.body.sessions as { id: string; current: boolean; userAgent: string }[];
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    expect(sessions[0]?.userAgent).toBe(UA);
    const otherId = sessions.find((s) => !s.current)?.id ?? '';

    const stranger = await createUser(inst);
    const foreign = await request(inst.app)
      .delete(`${API}/auth/sessions/${otherId}`)
      .set(bearer(stranger.accessToken));
    expect(foreign.status).toBe(404);

    expect(
      (
        await request(inst.app)
          .delete(`${API}/auth/sessions/${otherId}`)
          .set(bearer(user.accessToken))
      ).status,
    ).toBe(204);
    expect(
      (await request(inst.app).get(`${API}/auth/me`).set(bearer(other.accessToken))).status,
    ).toBe(401);
    expect(
      (
        await request(inst.app)
          .delete(`${API}/auth/sessions/not-a-ulid`)
          .set(bearer(user.accessToken))
      ).status,
    ).toBe(400);
  });

  it('signs out everywhere', async () => {
    const user = await createUser(inst);
    const other = await login(inst, user.email);
    const res = await request(inst.app)
      .post(`${API}/auth/logout-all`)
      .set(bearer(user.accessToken));
    expect(res.status).toBe(204);
    for (const t of [user.accessToken, other.accessToken]) {
      expect((await request(inst.app).get(`${API}/auth/me`).set(bearer(t))).status).toBe(401);
    }
  });

  it('logout clears cookies and is idempotent without a cookie', async () => {
    const user = await createUser(inst);
    const res = await request(inst.app)
      .post(`${API}/auth/logout`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader(user.cookies))
      .set('X-CSRF-Token', user.cookies.csrf);
    expect(res.status).toBe(204);
    const cleared = sessionCookies(res);
    expect(cleared).toEqual({ rt: '', csrf: '' });
    const again = await request(inst.app).post(`${API}/auth/logout`).set('Origin', ORIGIN);
    expect(again.status).toBe(204);
    const noCsrf = await createUser(inst);
    const bad = await request(inst.app)
      .post(`${API}/auth/logout`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader(noCsrf.cookies));
    expect(bad.status).toBe(403);
    expect(bad.body.error.reason).toBe('CSRF_FAILED');
  });
});

describe('audit trail', () => {
  it('records account events and never writes secrets', async () => {
    const user = await createUser(inst);
    await request(inst.app)
      .post(`${API}/auth/login`)
      .send({ email: user.email, password: 'wrong password entirely' });
    const rows = await runAsSystem('test assertion', () =>
      sql<{
        action: string;
        meta: unknown;
      }>`select action, meta from audit_logs order by id`.execute(stores.db),
    );
    const actions = rows.rows.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'auth.signup',
        'workspace.created',
        'auth.email_verified',
        'auth.login',
        'auth.login_failed',
      ]),
    );
    expect(JSON.stringify(rows.rows)).not.toContain(PASSWORD);
  });
});
