import type { NotificationLimits } from '../../src/modules/notifications/router.js';
import type { RetentionPolicy } from '../../src/infra/retention/sweeper.js';
import type { StorageGovernanceOptions } from '../../src/infra/storage/governance.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';
import { sql } from 'kysely';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import type { Response } from 'supertest';
import { composeApi, type ComposedApi } from '../../src/compose.js';
import { createApp } from '../../src/http/app.js';
import type { AuthLimits } from '../../src/http/middleware/auth-limits.js';
import type { AiComposeOptions } from '../../src/modules/ai/compose.js';
import type { IntegrationsComposeOptions } from '../../src/modules/integrations/compose.js';
import type { KbComposeOptions } from '../../src/modules/kb/compose.js';
import type { TicketingComposeOptions } from '../../src/modules/tickets/compose.js';
import type { WidgetComposeOptions } from '../../src/modules/widget/compose.js';
import type { MailLimits } from '../../src/infra/mail/guarded-mailer.js';
import type { QuotaStore } from '../../src/infra/quota/quota-store.js';
import type { InviteLimits } from '../../src/modules/workspaces/invites.service.js';
import { OutboxMailer, type Mailer, type MailMessage } from '../../src/infra/mail/mailer.js';
import { createMongo, type MongoHandle } from '../../src/infra/mongo/connection.js';
import { createMysql, type MysqlDb } from '../../src/infra/mysql/db.js';
import { migrations } from '../../src/infra/mysql/migrations/index.js';
import { createMigrator, migrateToLatest } from '../../src/infra/mysql/migrator.js';
import { PasswordHasher } from '../../src/infra/security/passwords.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { mysqlTestConfig, MYSQL_SKIP_REASON } from './mysql-env.js';
import { createLogger } from '../../src/observability/logger.js';
import { silentLogger } from './test-app.js';

/** TEST_LOGS=1 prints API error logs while debugging a suite. */
const logger = process.env['TEST_LOGS'] ? createLogger('error') : silentLogger;

export const ORIGIN = 'http://localhost:4200';
export const UA = 'resolve-tests/1.0';
export const PASSWORD = 'correct horse battery staple';
export const API = '/api/v1';

/** Fast argon2id parameters for tests (the timing test uses production parameters). */
export const FAST_ARGON2 = { memoryCost: 1024, timeCost: 1, parallelism: 1 };

const IDENTITY_TABLES = [
  'webhook_endpoints',
  'channels',
  'sla_policies',
  'audit_logs',
  'api_keys',
  'email_tokens',
  'refresh_tokens',
  'invites',
  'memberships',
  'users',
  'workspaces',
];

/** Limits high enough that only suites that test them hit them. */
export const RELAXED_LIMITS: Partial<AuthLimits> = {
  loginPerIpEmail: { windowMs: 60_000, limit: 10_000 },
  loginPerIp: { windowMs: 60_000, limit: 10_000 },
  loginPerAccount: { windowMs: 60_000, limit: 10_000 },
  signupPerIp: { windowMs: 60_000, limit: 10_000 },
  signupPerNetwork: { windowMs: 60_000, limit: 10_000 },
  signupGlobal: { windowMs: 60_000, limit: 10_000 },
  forgotPerIpEmail: { windowMs: 60_000, limit: 10_000 },
  forgotPerIp: { windowMs: 60_000, limit: 10_000 },
  tokenPerIp: { windowMs: 60_000, limit: 10_000 },
  refreshPerIp: { windowMs: 60_000, limit: 10_000 },
  perPrincipal: { windowMs: 60_000, limit: 10_000 },
  perWorkspace: { windowMs: 60_000, limit: 10_000 },
  sensitivePerUser: { windowMs: 60_000, limit: 10_000 },
};

/** Shared stores for a test file: one MySQL test schema, one Mongo memory replica set. */
export interface Stores {
  db: MysqlDb;
  mongo: MongoHandle;
  replSet: MongoMemoryReplSet;
  outboxDir: string;
}

export async function startStores(): Promise<Stores> {
  const cfg = mysqlTestConfig();
  if (!cfg) throw new Error(MYSQL_SKIP_REASON);
  const db = createMysql(cfg);
  await migrateToLatest(createMigrator(db, migrations));
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const mongo = createMongo({
    uri: replSet.getUri('resolve_phase2'),
    autoIndex: true,
    logger: silentLogger,
  });
  await mongo.connect();
  return { db, mongo, replSet, outboxDir: mkdtempSync(join(tmpdir(), 'resolve-outbox-')) };
}

export async function stopStores(s: Stores): Promise<void> {
  await s.mongo.close();
  await s.replSet.stop();
  await s.db.destroy();
  rmSync(s.outboxDir, { recursive: true, force: true });
}

/** Empties every identity table (FK checks off for the truncation only). */
export async function resetDatabase(db: MysqlDb): Promise<void> {
  await runAsSystem('test reset', async () => {
    await db.connection().execute(async (conn) => {
      await sql`SET FOREIGN_KEY_CHECKS = 0`.execute(conn);
      for (const t of IDENTITY_TABLES) await sql`TRUNCATE TABLE ${sql.table(t)}`.execute(conn);
      await sql`SET FOREIGN_KEY_CHECKS = 1`.execute(conn);
    });
  });
}

export interface Instance {
  app: Express;
  api: ComposedApi;
  outbox: string;
}

let instanceCounter = 0;

/** One API instance (own caches, limiters, event bus) on the shared stores. */
export function startInstance(
  s: Stores,
  opts: {
    limits?: Partial<AuthLimits>;
    mailer?: Mailer;
    passwords?: PasswordHasher;
    trustProxy?: boolean | number | string[];
    mailLimits?: Partial<MailLimits>;
    inviteLimits?: Partial<InviteLimits>;
    /** Isolated counters (budget tests); defaults to the shared Mongo store. */
    quotas?: QuotaStore;
    accessTokenSecret?: string;
    accessTokenPreviousSecret?: string;
    csrfSecret?: string;
    /** Knowledge base wiring (embeddings provider, queue/runner options). */
    kb?: KbComposeOptions;
    /** Phase 3 wiring (clock, job runner, IMAP connector, SSE limits). */
    ticketing?: TicketingComposeOptions;
    /** Phase 5 wiring (stub providers, outbound client, encryption keys). */
    ai?: AiComposeOptions;
    /** Named operator tokens for /api/v1/ops (outbound-mail kill switch, ADR-0018). */
    operatorTokens?: readonly { label: string; sha256: string }[];
    /** Phase 6 wiring (HTTP client allowing a local receiver, webhook limits). */
    integrations?: IntegrationsComposeOptions;
    /** Phase 7 widget limits and token lifetime. */
    widget?: WidgetComposeOptions;
    /** Storage quotas and the platform guard (release security RS-H2); off by default. */
    storage?: StorageGovernanceOptions;
    /** The composed retention sweeper (tests call runOnce; its timers start only with start()). */
    retention?: Partial<RetentionPolicy>;
    /** Notification centre rate limits (ADR-0024). */
    notifications?: Partial<NotificationLimits>;
  } = {},
): Instance {
  const outbox = join(s.outboxDir, `outbox-${String(++instanceCounter)}.jsonl`);
  const api = composeApi({
    config: {
      env: 'test',
      corsOrigins: [ORIGIN],
      appBaseUrl: ORIGIN,
      auth: {
        accessTokenSecret: opts.accessTokenSecret ?? 'test-access-secret-0123456789-abcdefghij',
        ...(opts.accessTokenPreviousSecret
          ? { accessTokenPreviousSecret: opts.accessTokenPreviousSecret }
          : {}),
        csrfSecret: opts.csrfSecret ?? 'test-csrf-secret-0123456789-abcdefghijklm',
        ephemeralSecrets: false,
      },
      mail: { transport: 'outbox', from: 'Resolve <test@localhost>', outboxPath: outbox },
      ...(opts.operatorTokens ? { operatorTokens: opts.operatorTokens } : {}),
    },
    logger,
    version: '9.9.9-test',
    mysql: s.db,
    mongo: s.mongo.connection,
    mailer: opts.mailer ?? new OutboxMailer(outbox, 'Resolve <test@localhost>', silentLogger),
    passwords: opts.passwords ?? new PasswordHasher(FAST_ARGON2),
    authLimits: { ...RELAXED_LIMITS, ...opts.limits },
    ...(opts.kb ? { kb: opts.kb } : {}),
    ...(opts.ticketing ? { ticketing: opts.ticketing } : {}),
    ...(opts.ai ? { ai: opts.ai } : {}),
    ...(opts.widget ? { widget: opts.widget } : {}),
    ...(opts.integrations ? { integrations: opts.integrations } : {}),
    ...(opts.quotas ? { quotas: opts.quotas } : {}),
    ...(opts.storage ? { storage: opts.storage } : {}),
    ...(opts.retention ? { retention: opts.retention } : {}),
    ...(opts.notifications ? { notifications: opts.notifications } : {}),
    // Production per-recipient caps; a large global budget so suites never share it by accident.
    // No reply reserve unless a suite asks for one: budget tests use tiny daily budgets.
    mailLimits: {
      dailyBudget: 1_000_000,
      priorityReserve: 100,
      replyReserve: 0,
      // A slice of the budget (it is hard-partitioned, re-review RH1), still never reached.
      newAccountVerifyHour: 100_000,
      newAccountVerifyDay: 100_000,
      ...opts.mailLimits,
    },
    inviteLimits: {
      perSenderHour: 1_000,
      newSenderHour: 1_000,
      perWorkspaceDay: 1_000,
      ...opts.inviteLimits,
    },
  });
  // Stores are connected here, so collections/indexes are created in the background (main.ts
  // awaits `init` before starting).
  api.init().catch((err: unknown) => {
    logger.error({ err }, 'collections/indexes could not be ensured');
  });
  api.start();
  const app = createApp({
    config: {
      trustProxy: opts.trustProxy ?? false,
      corsOrigins: [ORIGIN],
      rateLimit: { windowMs: 60_000, maxPerIp: 100_000 },
      readinessTimeoutMs: 500,
    },
    logger,
    version: '9.9.9-test',
    readiness: [],
    isDraining: () => false,
    rawRoutes: api.rawRoutes,
    routes: api.routes,
  });
  return { app, api, outbox };
}

export interface OutboxEntry extends MailMessage {
  at: string;
}

export function readOutbox(path: string): OutboxEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as OutboxEntry);
}

/** The token from the newest message with `tag` sent to `to`. */
export async function tokenFromOutbox(
  inst: Instance,
  tag: MailMessage['tag'],
  to: string,
): Promise<string> {
  await inst.api.background.drain();
  const mail = readOutbox(inst.outbox)
    .filter((m) => m.tag === tag && m.to === to)
    .at(-1);
  const token = mail ? /#token=([A-Za-z0-9_-]{43})/.exec(mail.text)?.[1] : undefined;
  if (!token) throw new Error(`no ${tag} mail with a token for ${to}`);
  return token;
}

export interface SessionCookies {
  rt: string;
  csrf: string;
}

/** Extracts the refresh + CSRF cookie values from a Set-Cookie response. */
export function sessionCookies(res: Response): SessionCookies {
  const raw = res.headers['set-cookie'] as unknown;
  const list = Array.isArray(raw) ? (raw as string[]) : [];
  const get = (name: string) => {
    const c = list.find((x) => x.startsWith(`${name}=`));
    return c ? decodeURIComponent(c.slice(name.length + 1).split(';')[0] ?? '') : '';
  };
  return { rt: get('__Secure-rs_rt'), csrf: get('__Host-rs_csrf') };
}

export function cookieHeader(c: SessionCookies): string {
  return `__Secure-rs_rt=${c.rt}; __Host-rs_csrf=${c.csrf}`;
}

export interface TestUser {
  email: string;
  userId: string;
  workspaceId: string;
  accessToken: string;
  cookies: SessionCookies;
}

let emailCounter = 0;
export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}.${String(Date.now())}.${String(++emailCounter)}@example.com`;
}

export async function login(
  inst: Instance,
  email: string,
  password = PASSWORD,
): Promise<{ accessToken: string; cookies: SessionCookies; userId: string }> {
  const res = await request(inst.app)
    .post(`${API}/auth/login`)
    .set('User-Agent', UA)
    .send({ email, password });
  if (res.status !== 200) throw new Error(`login failed: ${String(res.status)} ${res.text}`);
  const body = res.body as { accessToken: string; user: { id: string } };
  return { accessToken: body.accessToken, cookies: sessionCookies(res), userId: body.user.id };
}

/** Signs up (owner of a fresh workspace), optionally verifies the email, and signs in. */
export async function createUser(
  inst: Instance,
  opts: { email?: string; verify?: boolean; workspaceName?: string; displayName?: string } = {},
): Promise<TestUser> {
  const email = opts.email ?? uniqueEmail();
  const res = await request(inst.app)
    .post(`${API}/auth/signup`)
    .set('User-Agent', UA)
    .send({
      email,
      password: PASSWORD,
      displayName: opts.displayName ?? 'Test User',
      workspaceName: opts.workspaceName ?? 'Acme Support',
    });
  if (res.status !== 202) throw new Error(`signup failed: ${String(res.status)} ${res.text}`);
  await inst.api.background.drain(); // sign-up writes run in the background (review L1)
  if (opts.verify !== false) {
    const token = await tokenFromOutbox(inst, 'verify_email', email);
    const v = await request(inst.app).post(`${API}/auth/email/verify`).send({ token });
    if (v.status !== 204) throw new Error(`verify failed: ${String(v.status)} ${v.text}`);
  }
  const session = await login(inst, email);
  const me = await request(inst.app)
    .get(`${API}/auth/me`)
    .set('Authorization', `Bearer ${session.accessToken}`);
  const workspaceId = (me.body as { workspaces?: { id: string }[] }).workspaces?.[0]?.id;
  if (!workspaceId) throw new Error(`signup created no workspace: ${String(me.status)} ${me.text}`);
  return { email, workspaceId, ...session };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Invites `email` to `ws` as `role` (by `inviter`) and accepts it as a new user. */
export async function addMember(
  inst: Instance,
  inviter: TestUser,
  workspaceId: string,
  role: 'owner' | 'admin' | 'agent' | 'viewer',
  email = uniqueEmail(role),
): Promise<TestUser> {
  const inv = await request(inst.app)
    .post(`${API}/workspaces/${workspaceId}/invites`)
    .set(bearer(inviter.accessToken))
    .send({ email, role });
  if (inv.status !== 201) throw new Error(`invite failed: ${String(inv.status)} ${inv.text}`);
  const token = await tokenFromOutbox(inst, 'invite', email);
  const acc = await request(inst.app)
    .post(`${API}/invites/accept-new`)
    .set('User-Agent', UA)
    .send({ token, displayName: `Member ${role}`, password: PASSWORD });
  if (acc.status !== 201) throw new Error(`accept failed: ${String(acc.status)} ${acc.text}`);
  const body = acc.body as { accessToken: string; user: { id: string } };
  return {
    email,
    userId: body.user.id,
    workspaceId,
    accessToken: body.accessToken,
    cookies: sessionCookies(acc),
  };
}

/** Polls until `fn` resolves true (system events propagate asynchronously). */
export async function eventually(fn: () => Promise<boolean>, timeoutMs = 3_000): Promise<number> {
  const started = Date.now();
  for (;;) {
    if (await fn()) return Date.now() - started;
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}
