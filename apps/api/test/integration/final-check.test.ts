import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import {
  addMember,
  API,
  bearer,
  createUser,
  PASSWORD,
  readOutbox,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  tokenFromOutbox,
  uniqueEmail,
  type Instance,
  type Stores,
} from '../helpers/api-harness.js';

/** Phase 2 final check: FC-M1 (sign-up mail vs the reset reserve) and the RL5 owner notice. */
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
  fn: (i: Instance) => Promise<void>,
): Promise<void> {
  const i = startInstance(stores, opts);
  try {
    await fn(i);
  } finally {
    await i.api.stop();
  }
}

const signupFrom = (i: Instance, ip: string, email = uniqueEmail('throwaway')) =>
  request(i.app)
    .post(`${API}/auth/signup`)
    .set('X-Forwarded-For', ip)
    .send({ email, password: PASSWORD, displayName: 'T', workspaceName: 'W' });

describe('FC-M1: sign-up verification mail cannot drain the reset reserve', () => {
  it('reproduces the reviewer scenario: 25 sign-ups from 25 IPs, then the victim still gets a reset', async () => {
    await withInstance(
      {
        trustProxy: true,
        quotas: new MemoryQuotaStore(),
        mailLimits: {
          dailyBudget: 20,
          priorityReserve: 5,
          replyReserve: 0,
          newAccountVerifyHour: 8,
          newAccountVerifyDay: 8,
        },
      },
      async (i) => {
        const victim = await createUser(i); // its own sign-up mail uses one new-account unit
        for (let n = 0; n < 25; n++) {
          expect((await signupFrom(i, `198.51.${String(n)}.7`)).status).toBe(202);
        }
        await i.api.background.drain();
        const verifies = readOutbox(i.outbox).filter((m) => m.tag === 'verify_email');
        expect(verifies.length).toBe(8); // the new-account slice, nothing more
        await request(i.app).post(`${API}/auth/password/forgot`).send({ email: victim.email });
        await i.api.background.drain();
        const resets = readOutbox(i.outbox).filter(
          (m) => m.tag === 'reset_password' && m.to === victim.email,
        );
        expect(resets).toHaveLength(1);
      },
    );
  });

  it('a verify resend for a day-old-or-newer account stays in the new-account slice', async () => {
    await withInstance(
      {
        quotas: new MemoryQuotaStore(),
        mailLimits: {
          dailyBudget: 20,
          priorityReserve: 5,
          replyReserve: 0,
          newAccountVerifyHour: 1,
          newAccountVerifyDay: 1,
        },
      },
      async (i) => {
        const user = await createUser(i, { verify: false }); // used the single new-account unit
        const resend = await request(i.app)
          .post(`${API}/auth/email/verify/resend`)
          .set(bearer(user.accessToken));
        expect(resend.status).toBe(503); // not taken from the reset reserve
        await request(i.app).post(`${API}/auth/password/forgot`).send({ email: user.email });
        expect(await tokenFromOutbox(i, 'reset_password', user.email)).toHaveLength(43);
      },
    );
  });

  it('limits sign-ups per network and platform-wide, so rotating addresses does not help', async () => {
    await withInstance(
      {
        trustProxy: true,
        limits: {
          signupPerIp: { windowMs: 60_000, limit: 100 },
          signupPerNetwork: { windowMs: 60_000, limit: 3 },
          signupGlobal: { windowMs: 60_000, limit: 5 },
        },
      },
      async (i) => {
        for (let n = 1; n <= 3; n++)
          expect((await signupFrom(i, `203.0.113.${String(n)}`)).status).toBe(202);
        expect((await signupFrom(i, '203.0.113.200')).status).toBe(429); // same /24
        expect((await signupFrom(i, '198.51.100.1')).status).toBe(202);
        expect((await signupFrom(i, '192.0.2.1')).status).toBe(202);
        expect((await signupFrom(i, '100.64.0.1')).status).toBe(429); // global hourly cap
        await i.api.background.drain();
      },
    );
  });
});

describe('RL5 follow-up: owners hear about keys revoked by a reset', () => {
  it('emails every owner of the workspace with the number of revoked keys', async () => {
    await withInstance({}, async (i) => {
      const owner = await createUser(i, { workspaceName: 'Acme Desk' });
      const admin = await addMember(i, owner, owner.workspaceId, 'admin');
      const key = await request(i.app)
        .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
        .set(bearer(admin.accessToken))
        .send({ name: 'crm sync', scopes: ['workspace.read'] });
      expect(key.status).toBe(201);
      await request(i.app).post(`${API}/auth/password/forgot`).send({ email: admin.email });
      const token = await tokenFromOutbox(i, 'reset_password', admin.email);
      const reset = await request(i.app)
        .post(`${API}/auth/password/reset`)
        .send({ token, password: 'admin resets the password' });
      expect(reset.status).toBe(204);
      await i.api.background.drain();
      const notice = readOutbox(i.outbox).find(
        (m) => m.tag === 'security_notice' && m.to === owner.email,
      );
      expect(notice?.text).toContain('1 API key(s) in the workspace "Acme Desk" were revoked');
      expect(
        readOutbox(i.outbox).some((m) => m.tag === 'security_notice' && m.to === admin.email),
      ).toBe(false);
    });
  });
});
