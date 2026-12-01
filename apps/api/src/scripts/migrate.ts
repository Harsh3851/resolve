import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, type Config } from '../config/config.js';
import { loadEnvFile } from '../config/env-file.js';
import { createMysql } from '../infra/mysql/db.js';
import { migrations } from '../infra/mysql/migrations/index.js';
import {
  createMigrator,
  listMigrations,
  migrateDown,
  migrateToLatest,
  MigrationFailedError,
} from '../infra/mysql/migrator.js';
import { pruneAuditLog } from '../infra/retention/audit-retention.js';
import { setSystemScopeAuditor } from '../infra/tenancy/context.js';
import { createLogger } from '../observability/logger.js';

/**
 * Usage: npm run db:migrate [-- latest|down|status|retention]   (default: latest)
 * `retention` deletes audit log entries older than 400 days (AUDIT_RETENTION_DAYS). The API user
 * cannot: the audit log is append-only for it (release security RS-M3/RS-M4), so this runs with
 * the migration user, monthly (DEPLOY.md, "Data retention").
 */
const command = process.argv[2] ?? 'latest';
loadEnvFile(process.env['ENV_FILE'] ?? fileURLToPath(new URL('../../../../.env', import.meta.url)));
function bootConfig(): Config {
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
const logger = createLogger(config.logLevel === 'silent' ? 'info' : config.logLevel, {
  task: 'migrate',
});
setSystemScopeAuditor((entry) => {
  logger.info({ systemScope: entry }, 'system scope entered');
});
// Least privilege (release security RS-M4): the API's MYSQL_USER has DML only; migrations run
// as MIGRATION_MYSQL_USER (DDL) when it is set, never from the API host.
const db = createMysql(
  config.migrationMysql ? { ...config.mysql, ...config.migrationMysql, poolSize: 1 } : config.mysql,
);
logger.info(
  { database: config.mysql.database, user: config.migrationMysql ? 'migration' : 'api' },
  'connecting for migrations',
);
const migrator = createMigrator(db, migrations);

try {
  if (command === 'latest') {
    const results = await migrateToLatest(migrator);
    if (results.length === 0)
      logger.info({ database: config.mysql.database }, 'no pending migrations');
    for (const r of results)
      logger.info({ migration: r.migrationName, status: r.status }, 'migrated up');
  } else if (command === 'down') {
    const results = await migrateDown(migrator);
    if (results.length === 0) logger.info('nothing to roll back');
    for (const r of results)
      logger.info({ migration: r.migrationName, status: r.status }, 'migrated down');
  } else if (command === 'status') {
    for (const m of await listMigrations(migrator)) {
      logger.info(
        { migration: m.name, executedAt: m.executedAt?.toISOString() ?? null },
        'migration',
      );
    }
    logger.info(
      { database: config.mysql.database, total: Object.keys(migrations).length },
      'status',
    );
  } else if (command === 'retention') {
    const days = Number(process.env['AUDIT_RETENTION_DAYS'] ?? 400);
    if (!Number.isInteger(days) || days < 30) throw new Error('AUDIT_RETENTION_DAYS must be >= 30');
    const cutoff = new Date(Date.now() - days * 86_400_000);
    const deleted = await pruneAuditLog(db, cutoff);
    logger.info({ deleted, olderThanDays: days }, 'audit log retention applied');
  } else {
    logger.error({ command }, 'unknown command; use latest, down, status or retention');
    process.exitCode = 2;
  }
} catch (err) {
  if (err instanceof MigrationFailedError) {
    for (const r of err.results)
      logger.error({ migration: r.migrationName, status: r.status }, 'migration result');
  }
  logger.error({ err }, 'migration failed');
  process.exitCode = 1;
} finally {
  await db.destroy();
}
