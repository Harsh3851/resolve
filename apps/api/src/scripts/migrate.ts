import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config/config.js';
import { loadEnvFile } from '../config/env-file.js';
import { createMysql } from '../infra/mysql/db.js';
import { migrations } from '../infra/mysql/migrations/index.js';
import {
  createMigrator,
  migrateDown,
  migrateToLatest,
  MigrationFailedError,
} from '../infra/mysql/migrator.js';
import { createLogger } from '../observability/logger.js';

/** Usage: npm run db:migrate [-- latest|down|status]   (default: latest) */
const command = process.argv[2] ?? 'latest';
loadEnvFile(process.env['ENV_FILE'] ?? fileURLToPath(new URL('../../../../.env', import.meta.url)));
const config = loadConfig(process.env);
const logger = createLogger(config.logLevel === 'silent' ? 'info' : config.logLevel, {
  task: 'migrate',
});
const db = createMysql(config.mysql);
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
    for (const m of await migrator.getMigrations()) {
      logger.info(
        { migration: m.name, executedAt: m.executedAt?.toISOString() ?? null },
        'migration',
      );
    }
    logger.info(
      { database: config.mysql.database, total: Object.keys(migrations).length },
      'status',
    );
  } else {
    logger.error({ command }, 'unknown command; use latest, down or status');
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
