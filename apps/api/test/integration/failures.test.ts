/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../../src/compose.js';
import { createApp } from '../../src/http/app.js';
import { createMysql } from '../../src/infra/mysql/db.js';
import { PasswordHasher } from '../../src/infra/security/passwords.js';
import { API, FAST_ARGON2, startStores, stopStores, type Stores } from '../helpers/api-harness.js';
import { mysqlTestConfig } from '../helpers/mysql-env.js';
import { silentLogger } from '../helpers/test-app.js';

let stores: Stores;
beforeAll(async () => {
  stores = await startStores();
});
afterAll(async () => {
  await stopStores(stores);
});

describe('database failure handling', () => {
  it('returns a generic 500 envelope (no driver details) when MySQL is unreachable', async () => {
    const cfg = mysqlTestConfig();
    if (!cfg) throw new Error('mysql config');
    const deadDb = createMysql({ ...cfg, port: 1, poolSize: 1 });
    const api = composeApi({
      config: {
        env: 'test',
        corsOrigins: ['http://localhost:4200'],
        appBaseUrl: 'http://localhost:4200',
        auth: {
          accessTokenSecret: 'x'.repeat(40),
          csrfSecret: 'y'.repeat(40),
          ephemeralSecrets: false,
        },
        mail: { transport: 'outbox', from: 'a@b.c', outboxPath: `${stores.outboxDir}/dead.jsonl` },
      },
      logger: silentLogger,
      version: 't',
      mysql: deadDb,
      mongo: stores.mongo.connection,
      passwords: new PasswordHasher(FAST_ARGON2),
    });
    const app = createApp({
      config: {
        trustProxy: false,
        corsOrigins: [],
        rateLimit: { windowMs: 60_000, maxPerIp: 1000 },
        readinessTimeoutMs: 500,
      },
      logger: silentLogger,
      version: 't',
      readiness: [],
      isDraining: () => false,
      routes: api.routes,
    });
    try {
      const res = await request(app)
        .post(`${API}/auth/login`)
        .send({ email: 'a@example.com', password: 'whatever pass' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatchObject({ code: 'INTERNAL', message: 'Internal server error' });
      expect(res.text).not.toMatch(/ECONNREFUSED|mysql|127\.0\.0\.1/i);
      // Enumeration-safe forgot-password still answers 202; the failure is logged, not exposed.
      const forgot = await request(app)
        .post(`${API}/auth/password/forgot`)
        .send({ email: 'a@example.com' });
      expect(forgot.status).toBe(202);
      await api.background.drain();
    } finally {
      await api.stop();
      await deadDb.destroy();
    }
  });
});
