import { join } from 'node:path';
import { demoSessionResponseSchema, type DemoSessionResponse } from '@resolve/shared';
import { sql } from 'kysely';
import request from 'supertest';
import { composeApi } from '../../src/compose.js';
import { ManualClock } from '../../src/infra/clock.js';
import { createApp } from '../../src/http/app.js';
import { OutboxMailer } from '../../src/infra/mail/mailer.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { TABLE_SCOPES } from '../../src/infra/mysql/tenant-guard.js';
import { PasswordHasher } from '../../src/infra/security/passwords.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import type { AiComposeOptions } from '../../src/modules/ai/compose.js';
import type { DemoLimits } from '../../src/modules/demo/config.js';
import { ScriptedProvider, TEST_KEY, testHttpClient } from './ai-harness.js';
import {
  API,
  FAST_ARGON2,
  ORIGIN,
  RELAXED_LIMITS,
  sessionCookies,
  UA,
  type Instance,
  type SessionCookies,
  type Stores,
} from './api-harness.js';
import { HashEmbeddings } from './kb-harness.js';
import { silentLogger } from './test-app.js';
import { TEST_INBOX } from './ticketing.js';

export interface DemoInstance extends Instance {
  clock: ManualClock;
  groq: ScriptedProvider;
}

/** Limits that only the suites testing them reach. */
export const ROOMY: Partial<DemoLimits> = {
  enabled: true,
  maxConcurrent: 50,
  perPrefixConcurrent: 1_000,
  perNetworkConcurrent: 1_000,
  dailyCreations: 10_000,
  perPrefixHour: 1_000,
  perPrefixDay: 1_000,
  perNetworkHour: 1_000,
};

let counter = 0;

/**
 * An API instance with a manual clock, a scripted Groq provider, hashed embeddings, a client IP
 * from X-Forwarded-For (per-prefix limits) and the given demo limits.
 */
export function startDemoInstance(
  stores: Stores,
  opts: {
    limits?: Partial<DemoLimits>;
    perIpPerMinute?: number;
    clock?: ManualClock;
    /** AI module overrides (e.g. a config with the operator switch off). */
    ai?: Partial<AiComposeOptions>;
  } = {},
): DemoInstance {
  const clock = opts.clock ?? new ManualClock();
  const groq = new ScriptedProvider('groq');
  const outbox = join(stores.outboxDir, `demo-outbox-${String(++counter)}.jsonl`);
  const api = composeApi({
    config: {
      env: 'test',
      corsOrigins: [ORIGIN],
      appBaseUrl: ORIGIN,
      auth: {
        accessTokenSecret: 'test-access-secret-0123456789-abcdefghij',
        csrfSecret: 'test-csrf-secret-0123456789-abcdefghijklm',
        ephemeralSecrets: false,
      },
      mail: { transport: 'outbox', from: 'Resolve <test@localhost>', outboxPath: outbox },
    },
    logger: silentLogger,
    version: '9.9.9-test',
    mysql: stores.db,
    mongo: stores.mongo.connection,
    mailer: new OutboxMailer(outbox, 'Resolve <test@localhost>', silentLogger),
    passwords: new PasswordHasher(FAST_ARGON2),
    authLimits: RELAXED_LIMITS,
    mailLimits: {
      dailyBudget: 1_000_000,
      priorityReserve: 100,
      replyReserve: 0,
      newAccountVerifyHour: 100_000,
      newAccountVerifyDay: 100_000,
      perClass: { ticket_reply: { perRecipientHour: 10_000, perRecipientDay: 10_000 } },
    },
    inviteLimits: { perSenderHour: 1_000, newSenderHour: 1_000, perWorkspaceDay: 1_000 },
    kb: { embeddings: new HashEmbeddings(), minScore: 0.35 },
    ticketing: {
      clock,
      encryptionKeys: [{ kid: 't1', key: Buffer.alloc(32, 7) }],
      mailRetry: { baseMs: 1_000, capMs: 2_000 },
      runnerOptions: { pollMs: 25, concurrency: 4 },
      sseReconnectsPerMinute: 10_000,
      config: { inboundAddress: TEST_INBOX, messageIdDomain: 'resolve.test', mailMaxAttempts: 3 },
    },
    ai: {
      providers: [groq],
      encryptionKeys: [TEST_KEY],
      http: testHttpClient(),
      chain: { sleep: () => Promise.resolve(), maxRetryWaitMs: 2_000 },
      ...opts.ai,
    },
    demo: {
      limits: { ...ROOMY, ...opts.limits },
      perIpPerMinute: opts.perIpPerMinute ?? 10_000,
    },
  });
  api.init().catch(() => undefined);
  api.start();
  const app = createApp({
    config: {
      trustProxy: true,
      corsOrigins: [ORIGIN],
      rateLimit: { windowMs: 60_000, maxPerIp: 100_000 },
      readinessTimeoutMs: 500,
    },
    logger: silentLogger,
    version: '9.9.9-test',
    readiness: [],
    isDraining: () => false,
    rawRoutes: api.rawRoutes,
    routes: api.routes,
  });
  return { app, api, outbox, clock, groq };
}

export interface DemoVisitor {
  workspaceId: string;
  userId: string;
  accessToken: string;
  cookies: SessionCookies;
  expiresAt: string;
  body: DemoSessionResponse;
  setCookie: string[];
}

let ipCounter = 0;
/** A fresh IPv4 client address (its own /32 and, every 200 addresses, its own /24). */
export function nextIp(): string {
  ipCounter++;
  return `198.51.${String(100 + Math.floor(ipCounter / 200))}.${String(1 + (ipCounter % 200))}`;
}

export function startDemo(inst: Instance, ip = nextIp()) {
  return request(inst.app)
    .post(`${API}/demo/sessions`)
    .set('Origin', ORIGIN)
    .set('User-Agent', UA)
    .set('X-Forwarded-For', ip)
    .send({});
}

export async function createDemo(inst: Instance, ip = nextIp()): Promise<DemoVisitor> {
  const res = await startDemo(inst, ip);
  if (res.status !== 201) throw new Error(`demo failed: ${String(res.status)} ${res.text}`);
  const body = demoSessionResponseSchema.parse(res.body);
  const raw = res.headers['set-cookie'] as unknown;
  return {
    workspaceId: body.demo.workspaceId,
    userId: body.session.user.id,
    accessToken: body.session.accessToken,
    cookies: sessionCookies(res),
    expiresAt: body.demo.expiresAt,
    body,
    setCookie: Array.isArray(raw) ? (raw as string[]) : [],
  };
}

/** Job types the demo flows touch (ticketing, AI, KB, analytics, demo). */
const JOB_TYPES = [
  'mail.send',
  'sla.check',
  'audit.record',
  'ai.triage',
  'ai.draft',
  'ai.action.execute',
  'kb.ingest',
  'analytics.rollup',
  'csat.request',
  'webhook.fanout',
  'notifications.fanout',
  'demo.expire',
];

/** Waits until no job of those types is due (manual clock) or running. */
export async function settle(inst: DemoInstance, timeoutMs = 30_000): Promise<void> {
  const { queue, runner } = inst.api.ticketing;
  const started = Date.now();
  for (;;) {
    await runner.idle();
    const busy = await runAsSystem('test: settle demo jobs', () =>
      queue.model.countDocuments({
        type: op({ $in: JOB_TYPES }),
        $or: [{ status: 'queued', runAt: op({ $lte: inst.clock.now() }) }, { status: 'running' }],
      }),
    );
    if (busy === 0) {
      await runner.idle();
      return;
    }
    if (Date.now() - started > timeoutMs) throw new Error(`jobs did not settle (${String(busy)})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Every place a demo could leave data: each Mongo collection (any document mentioning one of
 * the ids anywhere) and each MySQL tenant table, plus the account tables.
 */
export async function leftovers(
  stores: Stores,
  ids: { workspaceId: string; userIds: readonly string[] },
): Promise<{ mongo: Record<string, number>; mysql: Record<string, number> }> {
  const needles = [ids.workspaceId, ...ids.userIds];
  const db = stores.mongo.connection.db;
  if (!db) throw new Error('mongo not connected');
  const mongo: Record<string, number> = {};
  for (const c of await db.listCollections().toArray()) {
    if (c.name.startsWith('system.')) continue;
    const docs = await db.collection(c.name).find({}).toArray();
    const hits = docs.filter((d) => {
      const text = JSON.stringify(d);
      return needles.some((n) => text.includes(n));
    }).length;
    if (hits > 0) mongo[c.name] = hits;
  }
  const mysql: Record<string, number> = {};
  await runAsSystem('test: demo leftovers', async () => {
    for (const [table, scope] of Object.entries(TABLE_SCOPES)) {
      if (scope === 'global') continue;
      const col = scope.tenant;
      const r = await sql<{
        n: number;
      }>`SELECT COUNT(*) AS n FROM ${sql.table(table)} WHERE ${sql.ref(col)} = ${ids.workspaceId}`.execute(
        stores.db,
      );
      const n = Number(r.rows[0]?.n ?? '0');
      if (n > 0) mysql[table] = n;
    }
    if (ids.userIds.length > 0) {
      for (const [table, col] of [
        ['users', 'id'],
        ['refresh_tokens', 'user_id'],
        ['email_tokens', 'user_id'],
        ['memberships', 'user_id'],
      ] as const) {
        const r = await sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM ${sql.table(table)} WHERE ${sql.ref(col)} IN (${sql.join([...ids.userIds])})`.execute(
          stores.db,
        );
        const n = Number(r.rows[0]?.n ?? '0');
        if (n > 0) mysql[`${table}(user)`] = n;
      }
    }
  });
  return { mongo, mysql };
}

/** Purges every demo session left by earlier tests (slot-sensitive suites start from zero). */
export async function purgeAllDemos(inst: DemoInstance): Promise<void> {
  const sessions = await inst.api.demo.sys.sessions.find({}, { _id: 1 }).lean().exec();
  for (const s of sessions) await inst.api.demo.service.purge(s._id, 'test', { final: true });
}
