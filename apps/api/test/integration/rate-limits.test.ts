/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PasswordHasher } from '../../src/infra/security/passwords.js';
import {
  API,
  bearer,
  createUser,
  PASSWORD,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  uniqueEmail,
  type Instance,
  type Stores,
} from '../helpers/api-harness.js';

let stores: Stores;

beforeAll(async () => {
  stores = await startStores();
});
afterAll(async () => {
  await stopStores(stores);
});
beforeEach(async () => {
  await resetDatabase(stores.db);
});

async function withInstance(
  opts: Parameters<typeof startInstance>[1],
  fn: (inst: Instance) => Promise<void>,
): Promise<void> {
  const inst = startInstance(stores, { trustProxy: true, ...opts });
  try {
    await fn(inst);
  } finally {
    await inst.api.stop();
  }
}

const loginFrom = (inst: Instance, email: string, password: string, ip: string) =>
  request(inst.app).post(`${API}/auth/login`).set('X-Forwarded-For', ip).send({ email, password });

describe('login throttling (RL)', () => {
  it('limits failed logins per IP + email, without counting successes', async () => {
    await withInstance(
      { limits: { loginPerIpEmail: { windowMs: 60_000, limit: 3 } } },
      async (inst) => {
        const user = await createUser(inst);
        for (let i = 0; i < 3; i++) {
          expect((await loginFrom(inst, user.email, PASSWORD, '198.51.100.1')).status).toBe(200);
        }
        for (let i = 0; i < 3; i++) {
          expect(
            (await loginFrom(inst, user.email, 'wrong password 123', '198.51.100.1')).status,
          ).toBe(401);
        }
        const blocked = await loginFrom(inst, user.email.toUpperCase(), PASSWORD, '198.51.100.1');
        expect(blocked.status).toBe(429);
        expect(blocked.body.error.code).toBe('RATE_LIMITED');
        expect(blocked.headers['retry-after']).toBeDefined();
        // Another network is not affected by this bucket.
        expect((await loginFrom(inst, user.email, PASSWORD, '198.51.100.2')).status).toBe(200);
      },
    );
  });

  it('locks an account after N failures across many IPs (distributed stuffing), for known and unknown emails alike', async () => {
    await withInstance(
      { limits: { loginPerAccount: { windowMs: 60_000, limit: 4 } } },
      async (inst) => {
        const user = await createUser(inst);
        const ghost = uniqueEmail('ghost');
        for (const email of [user.email, ghost]) {
          for (let i = 0; i < 4; i++) {
            expect(
              (await loginFrom(inst, email, 'wrong password 123', `192.0.2.${String(i + 1)}`))
                .status,
            ).toBe(401);
          }
          const locked = await loginFrom(inst, email, PASSWORD, '192.0.2.200');
          expect(locked.status).toBe(429);
        }
      },
    );
  });

  it('limits all logins per IP', async () => {
    await withInstance({ limits: { loginPerIp: { windowMs: 60_000, limit: 5 } } }, async (inst) => {
      for (let i = 0; i < 5; i++) {
        await loginFrom(inst, uniqueEmail(), 'whatever password', '203.0.113.50');
      }
      expect(
        (await loginFrom(inst, uniqueEmail(), 'whatever password', '203.0.113.50')).status,
      ).toBe(429);
      expect(
        (await loginFrom(inst, uniqueEmail(), 'whatever password', '203.0.113.51')).status,
      ).toBe(401);
    });
  });

  it('limits forgot-password per IP + email and sign-up per IP', async () => {
    await withInstance(
      {
        limits: {
          forgotPerIpEmail: { windowMs: 60_000, limit: 2 },
          signupPerIp: { windowMs: 60_000, limit: 2 },
        },
      },
      async (inst) => {
        const email = uniqueEmail();
        const forgot = () =>
          request(inst.app)
            .post(`${API}/auth/password/forgot`)
            .set('X-Forwarded-For', '203.0.113.9')
            .send({ email });
        expect((await forgot()).status).toBe(202);
        expect((await forgot()).status).toBe(202);
        expect((await forgot()).status).toBe(429);
        const signup = () =>
          request(inst.app).post(`${API}/auth/signup`).set('X-Forwarded-For', '203.0.113.77').send({
            email: uniqueEmail(),
            password: PASSWORD,
            displayName: 'A',
            workspaceName: 'W',
          });
        expect((await signup()).status).toBe(202);
        expect((await signup()).status).toBe(202);
        expect((await signup()).status).toBe(429);
        await inst.api.background.drain();
      },
    );
  });
});

describe('authenticated traffic limits (ADR-0012)', () => {
  it('throttles per user and per workspace, but many users behind one NAT IP are not throttled together', async () => {
    await withInstance(
      {
        limits: {
          // createUser() already spends one request (GET /auth/me) per user.
          perPrincipal: { windowMs: 60_000, limit: 6 },
          perWorkspace: { windowMs: 60_000, limit: 1_000 },
        },
      },
      async (inst) => {
        const users = [];
        for (let i = 0; i < 4; i++) users.push(await createUser(inst));
        const nat = '198.51.100.200';
        // 4 users x 5 requests from one IP: all succeed (far above any single user's limit).
        for (const u of users) {
          for (let i = 0; i < 5; i++) {
            const r = await request(inst.app)
              .get(`${API}/auth/me`)
              .set('X-Forwarded-For', nat)
              .set(bearer(u.accessToken));
            expect(r.status).toBe(200);
          }
        }
        const overLimit = await request(inst.app)
          .get(`${API}/auth/me`)
          .set('X-Forwarded-For', nat)
          .set(bearer(users[0]?.accessToken ?? ''));
        expect(overLimit.status).toBe(429);
      },
    );
    await withInstance(
      { limits: { perWorkspace: { windowMs: 60_000, limit: 3 } } },
      async (inst) => {
        const u = await createUser(inst);
        const get = () =>
          request(inst.app).get(`${API}/workspaces/${u.workspaceId}`).set(bearer(u.accessToken));
        for (let i = 0; i < 3; i++) expect((await get()).status).toBe(200);
        expect((await get()).status).toBe(429);
      },
    );
  });
});

/*
 * Median timing differences are load-sensitive on shared CI runners: they run in the nightly
 * workflow (`RUN_TIMING_TESTS=1`, .github/workflows/nightly.yml), not on every PR (Phase 8).
 */
describe.runIf(process.env['RUN_TIMING_TESTS'] === '1')('enumeration-safe timing', () => {
  it('sign-up for a registered and a new email: median difference < 10 ms (review L1)', async () => {
    await withInstance({ passwords: new PasswordHasher() }, async (inst) => {
      const user = await createUser(inst);
      const sample = async (email: string) => {
        const t = performance.now();
        const r = await request(inst.app)
          .post(`${API}/auth/signup`)
          .send({ email, password: PASSWORD, displayName: 'T', workspaceName: 'W' });
        expect(r.status).toBe(202);
        const elapsed = performance.now() - t;
        await inst.api.background.drain(); // keep background work out of the next sample
        return elapsed;
      };
      for (let i = 0; i < 3; i++) await sample(uniqueEmail('warm'));
      const existing: number[] = [];
      const fresh: number[] = [];
      for (let i = 0; i < 40; i++) {
        existing.push(await sample(user.email));
        fresh.push(await sample(uniqueEmail('new')));
      }
      const median = (xs: number[]) =>
        [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
      expect(Math.abs(median(existing) - median(fresh))).toBeLessThan(10);
    });
  }, 120_000);

  it('unknown email and wrong password: median difference < 10 ms over 200 samples (production argon2)', async () => {
    await withInstance({ passwords: new PasswordHasher() }, async (inst) => {
      const user = await createUser(inst);
      const sample = async (email: string) => {
        const t = performance.now();
        const r = await request(inst.app)
          .post(`${API}/auth/login`)
          .send({ email, password: 'not the right password' });
        expect(r.status).toBe(401);
        return performance.now() - t;
      };
      // Warm-up (dummy hash creation, JIT, pool).
      for (let i = 0; i < 5; i++) {
        await sample(user.email);
        await sample(uniqueEmail('warm'));
      }
      const known: number[] = [];
      const unknown: number[] = [];
      for (let i = 0; i < 100; i++) {
        known.push(await sample(user.email));
        unknown.push(await sample(uniqueEmail('ghost')));
      }
      const median = (xs: number[]) => {
        const s = [...xs].sort((a, b) => a - b);
        return ((s[49] ?? 0) + (s[50] ?? 0)) / 2;
      };
      expect(Math.abs(median(known) - median(unknown))).toBeLessThan(10);
    });
  }, 120_000);
});
