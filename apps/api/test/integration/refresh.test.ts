/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import {
  API,
  bearer,
  cookieHeader,
  createUser,
  ORIGIN,
  resetDatabase,
  sessionCookies,
  startInstance,
  startStores,
  stopStores,
  UA,
  type Instance,
  type SessionCookies,
  type Stores,
} from '../helpers/api-harness.js';

let stores: Stores;
let inst: Instance;

beforeAll(async () => {
  stores = await startStores();
  // Trust X-Forwarded-For from the test client so requests can come from chosen networks.
  inst = startInstance(stores, { trustProxy: true });
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});
beforeEach(async () => {
  await resetDatabase(stores.db);
});

interface RefreshOpts {
  origin?: string | null;
  csrf?: string | null;
  cookie?: string | null;
  ua?: string;
  ip?: string;
}

function refresh(c: SessionCookies, opts: RefreshOpts = {}) {
  let r = request(inst.app)
    .post(`${API}/auth/refresh`)
    .set('User-Agent', opts.ua ?? UA)
    .set('X-Forwarded-For', opts.ip ?? '203.0.113.10');
  if (opts.origin !== null) r = r.set('Origin', opts.origin ?? ORIGIN);
  if (opts.cookie !== null) r = r.set('Cookie', opts.cookie ?? cookieHeader(c));
  if (opts.csrf !== null) r = r.set('X-CSRF-Token', opts.csrf ?? c.csrf);
  return r;
}

async function loginFrom(email: string, ip = '203.0.113.10') {
  const res = await request(inst.app)
    .post(`${API}/auth/login`)
    .set('User-Agent', UA)
    .set('X-Forwarded-For', ip)
    .send({ email, password: 'correct horse battery staple' });
  expect(res.status).toBe(200);
  return {
    cookies: sessionCookies(res),
    accessToken: (res.body as { accessToken: string }).accessToken,
  };
}

async function family(rt: string): Promise<{ live: number; reasons: string[] }> {
  const r = await runAsSystem('test assertion', () =>
    sql<{ revoked_at: Date | null; revoke_reason: string | null }>`
      select t.revoked_at, t.revoke_reason from refresh_tokens t
      join refresh_tokens p on p.family_id = t.family_id
      where p.token_hash = unhex(sha2(${rt}, 256))`.execute(stores.db),
  );
  return {
    live: r.rows.filter((x) => x.revoked_at === null).length,
    reasons: r.rows.map((x) => x.revoke_reason ?? 'live').sort(),
  };
}

describe('refresh rotation', () => {
  it('rotates: new refresh token, same CSRF token (family-bound), new access token', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    const res = await refresh(s.cookies);
    expect(res.status).toBe(200);
    const next = sessionCookies(res);
    expect(next.rt).not.toBe(s.cookies.rt);
    expect(next.csrf).toBe(s.cookies.csrf);
    const token = (res.body as { accessToken: string }).accessToken;
    expect((await request(inst.app).get(`${API}/auth/me`).set(bearer(token))).status).toBe(200);
    // Chains: the child rotates too.
    expect((await refresh(next)).status).toBe(200);
    expect(await family(next.rt)).toMatchObject({ live: 1 });
  });

  it('detects reuse of a rotated token after the grace window and revokes the whole family', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    const child = sessionCookies(await refresh(s.cookies));
    const grandchild = sessionCookies(await refresh(child));
    await runAsSystem('test fixture', () =>
      sql`update refresh_tokens set revoked_at = revoked_at - interval 11 second
          where revoke_reason = 'replaced'`.execute(stores.db),
    );
    const replay = await refresh(s.cookies);
    expect(replay.status).toBe(401);
    expect(replay.body.error.reason).toBe('SESSION_REVOKED');
    expect(sessionCookies(replay)).toEqual({ rt: '', csrf: '' });
    // Every descendant is now rejected too.
    expect((await refresh(child)).status).toBe(401);
    expect((await refresh(grandchild)).status).toBe(401);
    expect((await request(inst.app).get(`${API}/auth/me`).set(bearer(s.accessToken))).status).toBe(
      401,
    );
    expect((await family(s.cookies.rt)).live).toBe(0);
    const audit = await runAsSystem('test assertion', () =>
      sql<{
        n: number;
      }>`select count(*) as n from audit_logs where action = 'auth.refresh_reuse_detected'`.execute(
        stores.db,
      ),
    );
    expect(Number(audit.rows[0]?.n)).toBeGreaterThanOrEqual(1);
  });

  it('gives a sibling within the grace window from the same user agent and network', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email, '203.0.113.10');
    const first = await refresh(s.cookies, { ip: '203.0.113.10' });
    // Second tab, same browser, another address in the same /24, within 10 s.
    const second = await refresh(s.cookies, { ip: '203.0.113.99' });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(sessionCookies(second).rt).not.toBe(sessionCookies(first).rt);
    expect((await family(s.cookies.rt)).live).toBe(2);
  });

  it('treats a grace-window refresh from a different user agent as reuse', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    const first = sessionCookies(await refresh(s.cookies));
    const stolen = await refresh(s.cookies, { ua: 'curl/8.0' });
    expect(stolen.status).toBe(401);
    expect((await refresh(first)).status).toBe(401);
  });

  it('treats a grace-window refresh from a different network as reuse (IPv4 /24 and IPv6 /56)', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email, '203.0.113.10');
    await refresh(s.cookies, { ip: '203.0.113.10' });
    expect((await refresh(s.cookies, { ip: '198.51.100.10' })).status).toBe(401);

    const v6 = await loginFrom(user.email, '2001:db8:aa:bb00::1');
    expect((await refresh(v6.cookies, { ip: '2001:db8:aa:bb00::1' })).status).toBe(200);
    // Same /56 (2001:db8:aa:bbXX::/56 differs only in the last 8 bits of group 4): sibling.
    expect((await refresh(v6.cookies, { ip: '2001:db8:aa:bbff::7' })).status).toBe(200);
    // Different /56: reuse.
    expect((await refresh(v6.cookies, { ip: '2001:db8:aa:cc00::1' })).status).toBe(401);
  });

  it('does not resurrect a family that was logged out, even within the grace window', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    const child = sessionCookies(await refresh(s.cookies));
    const out = await request(inst.app)
      .post(`${API}/auth/logout`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader(child))
      .set('X-CSRF-Token', child.csrf);
    expect(out.status).toBe(204);
    expect((await refresh(s.cookies)).status).toBe(401);
    expect((await refresh(child)).status).toBe(401);
  });

  it('rejects a refresh after the 90-day family cap and an expired token', async () => {
    const user = await createUser(inst);
    const a = await loginFrom(user.email);
    await runAsSystem('test fixture', () =>
      sql`update refresh_tokens set family_created_at = family_created_at - interval 91 day
          where token_hash = unhex(sha2(${a.cookies.rt}, 256))`.execute(stores.db),
    );
    expect((await refresh(a.cookies)).status).toBe(401);
    expect((await family(a.cookies.rt)).reasons).toEqual(['family_expired']);

    const b = await loginFrom(user.email);
    await runAsSystem('test fixture', () =>
      sql`update refresh_tokens set expires_at = utc_timestamp(3) - interval 1 second
          where token_hash = unhex(sha2(${b.cookies.rt}, 256))`.execute(stores.db),
    );
    expect((await refresh(b.cookies)).status).toBe(401);
  });

  it('rejects unknown tokens and requests without a refresh cookie', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    expect((await refresh({ rt: 'x'.repeat(43), csrf: s.cookies.csrf })).status).toBe(401);
    const none = await refresh(s.cookies, { cookie: `__Host-rs_csrf=${s.cookies.csrf}` });
    expect(none.status).toBe(401);
  });

  it('a disabled user cannot refresh', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    await inst.api.services.auth.disableUser(user.userId, { ip: null, userAgent: null });
    expect((await refresh(s.cookies)).status).toBe(401);
  });
});

describe('refresh CSRF and Origin (ADR-0006)', () => {
  it('rejects a missing or wrong Origin', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    for (const origin of [null, 'https://evil.example', 'http://localhost:4201']) {
      const res = await refresh(s.cookies, { origin });
      expect(res.status).toBe(403);
      expect(res.body.error.reason).toBe('ORIGIN_NOT_ALLOWED');
    }
    expect((await refresh(s.cookies)).status).toBe(200);
  });

  it('rejects a missing header, a header that differs from the cookie, and a missing cookie', async () => {
    const user = await createUser(inst);
    const s = await loginFrom(user.email);
    const cases: RefreshOpts[] = [
      { csrf: null },
      { csrf: 'forged-value' },
      { cookie: `__Secure-rs_rt=${s.cookies.rt}` },
    ];
    for (const c of cases) {
      const res = await refresh(s.cookies, c);
      expect(res.status).toBe(403);
      expect(res.body.error.reason).toBe('CSRF_FAILED');
    }
    // A CSRF failure never consumes or revokes the session.
    expect((await refresh(s.cookies)).status).toBe(200);
  });

  it('rejects a CSRF token from another session family even when cookie and header match', async () => {
    const user = await createUser(inst);
    const mine = await loginFrom(user.email);
    const other = await loginFrom(user.email);
    const res = await refresh(mine.cookies, {
      cookie: `__Secure-rs_rt=${mine.cookies.rt}; __Host-rs_csrf=${other.cookies.csrf}`,
      csrf: other.cookies.csrf,
    });
    expect(res.status).toBe(403);
    expect(res.body.error.reason).toBe('CSRF_FAILED');
  });
});
