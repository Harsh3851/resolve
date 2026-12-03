import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, type Config } from './config/config.js';
import { loadEnvFile } from './config/env-file.js';
import { readVersion } from './config/version.js';
import { composeApi } from './compose.js';
import { createApp } from './http/app.js';
import { maxIdlePollMsForRole } from './infra/jobs/runner.js';
import { createMongo, mongoReadiness } from './infra/mongo/connection.js';
import { createMysql, mysqlReadiness } from './infra/mysql/db.js';
import { createShutdown } from './lifecycle/shutdown.js';
import { setSystemScopeAuditor } from './infra/tenancy/context.js';
import { createMailer } from './infra/mail/mailer.js';
import { createFatalAlerter } from './observability/alerts.js';
import { createLogger } from './observability/logger.js';

const ROOT_ENV_FILE = fileURLToPath(new URL('../../../.env', import.meta.url));

function bootConfig(): Config {
  loadEnvFile(process.env['ENV_FILE'] ?? ROOT_ENV_FILE);
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

const config = bootConfig();
const logger = createLogger(config.logLevel, { env: config.env });
const version = readVersion();
// Fatal errors are emailed to ALERT_EMAIL (at most one per 10 minutes), Phase 9.
const alerter = createFatalAlerter({
  to: config.alertEmail,
  mailer: createMailer(config.mail, logger),
  logger,
  meta: { env: config.env, version },
});
/** Logs, alerts (bounded wait) and shuts down with `code`. */
const fail = (event: string, err: unknown, code: number): void => {
  void alerter.notify(event, err).finally(() => void shutdown(event, code));
};
setSystemScopeAuditor((entry) => {
  // Routine queue polling is audited at debug; every other entry stays at info.
  if (entry.routine) logger.debug({ systemScope: entry }, 'system scope entered');
  else logger.info({ systemScope: entry }, 'system scope entered');
});

const STARTUP_MYSQL_TIMEOUT_MS = 60_000;
/** Same startup deadline as MySQL: an unreachable Atlas fails the boot (log + alert, restart). */
const STARTUP_MONGO_TIMEOUT_MS = 60_000;

const mysql = createMysql(config.mysql);
const mongo = createMongo({
  uri: config.mongoUri,
  autoIndex: config.env !== 'production',
  logger,
  connectDeadlineMs: STARTUP_MONGO_TIMEOUT_MS,
});

if (process.env['RENDER'] === 'true' && config.mail.transport === 'smtp') {
  // Render's free plan blocks outbound ports 25, 465 and 587: every send would time out.
  logger.warn(
    'MAIL_TRANSPORT=smtp on Render: the free plan blocks outbound SMTP; use gmail_api (ADR-0020)',
  );
}

if (config.auth.ephemeralSecrets) {
  logger.warn(
    'ACCESS_TOKEN_SECRET/CSRF_SECRET not set: using per-process secrets (sessions end on restart)',
  );
}
const workerIdleCeiling = maxIdlePollMsForRole(config.role);
const api = composeApi({
  config,
  logger,
  version,
  mysql,
  mongo: mongo.connection,
  kb: { config: config.kb },
  ticketing: {
    config: config.ticketing,
    encryptionKeys: config.encryptionKeys,
    runJobs: config.role !== 'http',
    // A separate worker cannot be woken by the HTTP process's enqueues: poll idle at most 2 s.
    ...(workerIdleCeiling !== undefined
      ? { runnerOptions: { maxIdlePollMs: workerIdleCeiling } }
      : {}),
  },
  ai: {
    config: config.ai,
    encryptionKeys: config.encryptionKeys,
    production: config.env === 'production',
  },
  // Per-workspace byte quotas and the platform storage guard (release security RS-H2).
  storage: {
    limits: {
      tiers: config.storage.tiers,
      owner: config.storage.ownerBytes,
      attachments: config.storage.attachments,
    },
    platform: {
      platformBytes: config.storage.platformBytes,
      admissionRatio: config.storage.admissionRatio,
      readOnlyRatio: config.storage.readOnlyRatio,
      checkIntervalMs: config.storage.checkIntervalMs,
    },
  },
  // Behind the Pages Function proxy: count its invocations against the daily quota (RS-M5).
  ...(config.proxySecret ? { edgeUsage: { dailyLimit: config.pagesFunctionsDailyLimit } } : {}),
  // Retention (RS-M3): purge deleted workspaces after 30 days, expired tokens, dead jobs.
  retention: {},
});

let draining = false;
// /ready stays false until collections and indexes exist and the background work has started.
let started = false;
const startupReadiness = {
  name: 'startup',
  check: () => (started ? Promise.resolve() : Promise.reject(new Error('starting up'))),
};
const app = createApp({
  config,
  logger,
  version,
  readiness: [mysqlReadiness(mysql), mongoReadiness(mongo.connection), startupReadiness],
  isDraining: () => draining,
  rawRoutes: api.rawRoutes,
  routes: api.routes,
  ...(api.edgeUsage ? { onEdgeRequest: () => api.edgeUsage?.count() } : {}),
});

const server = createServer(app);
server.keepAliveTimeout = 65_000; // above typical LB idle timeouts (60s)
server.headersTimeout = 66_000;

const shutdown = createShutdown({
  server,
  logger,
  graceMs: config.shutdownGraceMs,
  drainDelayMs: config.drainDelayMs,
  markDraining: () => {
    draining = true;
    // End SSE streams first so clients reconnect elsewhere instead of holding the drain open.
    api.ticketing.beginDrain();
  },
  resources: [
    { name: 'api', close: () => api.stop() },
    { name: 'mongo', close: () => mongo.close() },
    { name: 'mysql', close: () => mysql.destroy() },
  ],
  exit: (code) => process.exit(code),
});

server.on('error', (err) => {
  logger.fatal({ err }, 'http server error');
  void alerter.notify('http server error', err).finally(() => process.exit(1));
});

/** Waits for MySQL to answer (bounded), so a broken database fails the boot instead of requests. */
async function waitForMysql(): Promise<void> {
  const check = mysqlReadiness(mysql);
  const deadline = Date.now() + STARTUP_MYSQL_TIMEOUT_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      await check.check(new AbortController().signal);
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      logger.warn({ err, attempt }, 'mysql not reachable yet; retrying');
      await new Promise((r) => setTimeout(r, Math.min(500 * attempt, 5_000)));
    }
  }
}

/**
 * Boot order (fixes a live-preview race, 30-11-2026): connect Mongo and MySQL, create every
 * collection and index (unique/idempotency ones included), start the event streams and job
 * runners, and only then listen. Any failure exits non-zero, so the platform restarts the
 * instance instead of serving without its indexes.
 */
async function boot(): Promise<void> {
  await mongo.connect();
  await waitForMysql();
  await api.init();
  api.start();
  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, resolve);
  });
  started = true;
  logger.info({ host: config.host, port: config.port, version }, 'resolve-api listening');
}

boot().catch((err: unknown) => {
  logger.fatal({ err }, 'startup failed');
  fail('startupFailed', err, 1);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void shutdown(signal, 0));
}
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  fail('unhandledRejection', reason, 1);
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  fail('uncaughtException', err, 1);
});
