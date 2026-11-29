import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, type Config } from './config/config.js';
import { loadEnvFile } from './config/env-file.js';
import { readVersion } from './config/version.js';
import { composeApi } from './compose.js';
import { createApp } from './http/app.js';
import { createMongo, mongoReadiness } from './infra/mongo/connection.js';
import { createMysql, mysqlReadiness } from './infra/mysql/db.js';
import { createShutdown } from './lifecycle/shutdown.js';
import { setSystemScopeAuditor } from './infra/tenancy/context.js';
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
setSystemScopeAuditor((entry) => {
  // Routine queue polling is audited at debug; every other entry stays at info.
  if (entry.routine) logger.debug({ systemScope: entry }, 'system scope entered');
  else logger.info({ systemScope: entry }, 'system scope entered');
});

const mysql = createMysql(config.mysql);
const mongo = createMongo({
  uri: config.mongoUri,
  autoIndex: config.env !== 'production',
  logger,
});

if (config.auth.ephemeralSecrets) {
  logger.warn(
    'ACCESS_TOKEN_SECRET/CSRF_SECRET not set: using per-process secrets (sessions end on restart)',
  );
}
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
  },
});

let draining = false;
const app = createApp({
  config,
  logger,
  version,
  readiness: [mysqlReadiness(mysql), mongoReadiness(mongo.connection)],
  isDraining: () => draining,
  rawRoutes: api.rawRoutes,
  routes: api.routes,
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
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  logger.info({ host: config.host, port: config.port, version }, 'resolve-api listening');
});

api.start();
void mongo.connect();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void shutdown(signal, 0));
}
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  void shutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  void shutdown('uncaughtException', 1);
});
