import type { Config } from '../../src/config/config.js';
import { assertTestDatabase } from './test-app.js';

/**
 * MySQL settings for integration tests: same server/user as the app, but always the
 * dedicated test schema (MYSQL_TEST_DATABASE). Returns undefined only when MySQL is not
 * configured at all, so suites can skip with a clear reason. A configured but unreachable
 * server fails the suite instead of skipping.
 */
export function mysqlTestConfig(): Config['mysql'] | undefined {
  const env = process.env;
  const host = env['MYSQL_HOST'];
  const user = env['MYSQL_USER'];
  const database = env['MYSQL_TEST_DATABASE'];
  if (!host || !user || !database) {
    // In CI (or when explicitly required) a missing configuration is a failure, not a skip.
    if (env['CI'] || env['REQUIRE_INTEGRATION'] === '1') throw new Error(MYSQL_SKIP_REASON);
    return undefined;
  }
  assertTestDatabase(database);
  return {
    host,
    port: Number(env['MYSQL_PORT'] ?? 3306),
    user,
    password: env['MYSQL_PASSWORD'] ?? '',
    database,
    poolSize: 4,
    // TiDB Cloud requires TLS: MYSQL_TEST_SSL=verify-identity runs the suites against it with the
    // public CA bundle (docs/DEPLOY.md, "TiDB check"). Local servers stay plain-text.
    ssl:
      env['MYSQL_TEST_SSL'] === 'verify-identity'
        ? { mode: 'verify-identity', ca: 'system' }
        : { mode: 'disabled' },
  };
}

export const MYSQL_SKIP_REASON =
  'MySQL integration tests skipped: set MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD and MYSQL_TEST_DATABASE (see .env.example)';
