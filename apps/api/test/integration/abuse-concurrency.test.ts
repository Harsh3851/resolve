/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GuardedMailer, MailQuotaError } from '../../src/infra/mail/guarded-mailer.js';
import type { MailMessage } from '../../src/infra/mail/mailer.js';
import { createMongoQuotaStore } from '../../src/infra/mongo/quota-store.js';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { PasswordHasher } from '../../src/infra/security/passwords.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import {
  API,
  bearer,
  createUser,
  FAST_ARGON2,
  PASSWORD,
  readOutbox,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  uniqueEmail,
  type Instance,
  type Stores,
} from '../helpers/api-harness.js';
import { silentLogger } from '../helpers/test-app.js';

/** Phase 2 re-review: RH1 (enumeration oracle), RH2 (atomic caps), RM1 (recovery DoS). */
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

const message = (to: string, tag: MailMessage['tag']): MailMessage => ({
  to,
  tag,
  subject: 's',
  text: 't',
  html: 'h',
});

describe('RH1: no registered/unregistered oracle under argon2 saturation', () => {
  it('a saturated cold start leaves known and unknown logins identical (401 when idle)', async () => {
    // Fresh hasher = cold start; one slot, no queue: saturation is immediate.
    await withInstance(
      { passwords: new PasswordHasher(FAST_ARGON2, 1, { maxQueue: 0 }) },
      async (i) => {
        const user = await createUser(i);
        const login = (email: string) =>
          request(i.app).post(`${API}/auth/login`).send({ email, password: 'wrong password!!' });
        const burst = await Promise.all([
          ...Array.from({ length: 12 }, () => login(user.email)),
          ...Array.from({ length: 12 }, () => login(uniqueEmail('ghost'))),
        ]);
        const busy = burst.filter((r) => r.status === 503);
        expect(busy.length).toBeGreaterThan(0);
        // Every overload answer has the same shape for both kinds of email.
        const shapes = new Set(
          busy.map((r) => JSON.stringify([r.status, r.body.error.code, r.headers['retry-after']])),
        );
        expect(shapes.size).toBe(1);
        // Idle: the oracle is gone for good (the reviewer's repro gave 401 vs 503 here).
        for (let round = 0; round < 3; round++) {
          expect((await login(user.email)).status).toBe(401);
          expect((await login(uniqueEmail('ghost'))).status).toBe(401);
        }
      },
    );
  });
});

describe('RH2: every abuse cap is atomic under concurrent bursts', () => {
  it('the durable store hands out exactly `limit` reservations to a parallel burst', async () => {
    const store = createMongoQuotaStore(stores.mongo.connection);
    const key = `burst:${uniqueEmail()}`;
    const results = await Promise.all(
      Array.from({ length: 60 }, () => store.reserve(key, 60_000, 7)),
    );
    expect(results.filter(Boolean)).toHaveLength(7);
    await store.refund(key, 60_000);
    expect(await store.reserve(key, 60_000, 7)).toBe(true);
    expect(await store.reserve(key, 60_000, 7)).toBe(false);
  });

  it('weighted take() never passes the limit under a parallel burst; give() floors at zero', async () => {
    const store = createMongoQuotaStore(stores.mongo.connection);
    const key = `tokens:${uniqueEmail()}`;
    // 40 parallel takes of 300 against 3 000, on a fresh window (first upserts race too).
    const results = await Promise.all(
      Array.from({ length: 40 }, () => store.take(key, 60_000, 300, 3_000)),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await store.peek(key, 60_000)).toBe(3_000);
    expect(await store.take(key, 60_000, 1, 3_000)).toBe(false);
    await store.give(key, 60_000, 500);
    expect(await store.peek(key, 60_000)).toBe(2_500);
    expect(await store.take(key, 60_000, 500, 3_000)).toBe(true);
    await store.give(key, 60_000, 99_999);
    expect(await store.peek(key, 60_000)).toBe(0);
    expect(await store.take(key, 60_000, 3_001, 3_000)).toBe(false);
  });

  it('per-recipient cap: 30 parallel mails to one address deliver exactly the cap', async () => {
    let delivered = 0;
    const mailer = new GuardedMailer(
      {
        send: () => {
          delivered++;
          return Promise.resolve();
        },
      },
      createMongoQuotaStore(stores.mongo.connection),
      { perRecipientHour: 3, perRecipientDay: 10, dailyBudget: 1_000, priorityReserve: 10 },
      silentLogger,
    );
    const victim = uniqueEmail('victim');
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, () => mailer.send(message(victim, 'invite'))),
    );
    expect(delivered).toBe(3);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of results.filter((x) => x.status === 'rejected')) {
      expect(r.reason).toBeInstanceOf(MailQuotaError);
    }
  });

  it('global budget: 60 parallel notices deliver exactly budget - reserve; the reserve stays usable', async () => {
    let delivered = 0;
    const mailer = new GuardedMailer(
      {
        send: () => {
          delivered++;
          return Promise.resolve();
        },
      },
      new MemoryQuotaStore(),
      { perRecipientHour: 3, perRecipientDay: 10, dailyBudget: 20, priorityReserve: 5 },
      silentLogger,
    );
    await Promise.allSettled(
      Array.from({ length: 60 }, (_v, n) =>
        mailer.send(message(`n${String(n)}@example.com`, 'invite')),
      ),
    );
    expect(delivered).toBe(15);
    await mailer.send(message('owner@example.com', 'reset_password'));
    expect(delivered).toBe(16);
  });

  it('invite quota: 20 parallel invites from a new sender create exactly the limit', async () => {
    await withInstance(
      { inviteLimits: { newSenderHour: 5, perSenderHour: 50, perWorkspaceDay: 100 } },
      async (i) => {
        const owner = await createUser(i);
        const results = await Promise.all(
          Array.from({ length: 20 }, () =>
            request(i.app)
              .post(`${API}/workspaces/${owner.workspaceId}/invites`)
              .set(bearer(owner.accessToken))
              .send({ email: uniqueEmail('burst'), role: 'viewer' }),
          ),
        );
        expect(results.filter((r) => r.status === 201)).toHaveLength(5);
        expect(results.filter((r) => r.status === 429)).toHaveLength(15);
      },
    );
  });

  it('a refused or failed invite gives its quota back', async () => {
    await withInstance(
      { inviteLimits: { newSenderHour: 1, perSenderHour: 1, perWorkspaceDay: 100 } },
      async (i) => {
        const owner = await createUser(i);
        const invite = (email: string) =>
          request(i.app)
            .post(`${API}/workspaces/${owner.workspaceId}/invites`)
            .set(bearer(owner.accessToken))
            .send({ email, role: 'viewer' });
        // Inviting an existing member fails (409) and must not consume the single slot.
        expect((await invite(owner.email)).status).toBe(409);
        expect((await invite(uniqueEmail())).status).toBe(201);
        expect((await invite(uniqueEmail())).status).toBe(429);
      },
    );
  });
});

describe('RM1: notices cannot starve the recipient’s recovery mail', () => {
  it('after many sign-ups with the victim’s address, the victim still receives a reset link', async () => {
    await withInstance({}, async (i) => {
      const victim = await createUser(i);
      for (let n = 0; n < 12; n++) {
        await request(i.app)
          .post(`${API}/auth/signup`)
          .send({ email: victim.email, password: PASSWORD, displayName: 'X', workspaceName: 'Y' });
      }
      await i.api.background.drain();
      const notices = readOutbox(i.outbox).filter(
        (m) => m.to === victim.email && m.tag === 'account_exists',
      );
      expect(notices).toHaveLength(1); // one notice per address per day
      await request(i.app).post(`${API}/auth/password/forgot`).send({ email: victim.email });
      await i.api.background.drain();
      const resets = readOutbox(i.outbox).filter(
        (m) => m.to === victim.email && m.tag === 'reset_password',
      );
      expect(resets).toHaveLength(1);
    });
  });

  it('an undelivered reset link does not occupy a live-link slot', async () => {
    await withInstance({ mailLimits: { perRecipientHour: 1, perRecipientDay: 10 } }, async (i) => {
      const user = await createUser(i);
      const forgot = () =>
        request(i.app).post(`${API}/auth/password/forgot`).send({ email: user.email });
      for (let n = 0; n < 4; n++) await forgot(); // 1 delivered (cap 1/h), 3 refused
      await i.api.background.drain();
      const live = await runAsSystem('test assertion', () =>
        sql<{ n: number }>`select count(*) as n from email_tokens
            where user_id = ${user.userId} and purpose = 'reset_password' and used_at is null`.execute(
          stores.db,
        ),
      );
      expect(Number(live.rows[0]?.n)).toBe(1); // refused links were deleted
    });
  });
});
