import { TABLE_SCOPES } from '../infra/mysql/tenant-guard.js';
import { APPEND_ONLY_TABLES } from '../infra/mysql/append-only.js';

/*
 * Least-privilege database users (release security RS-M4, docs/DEPLOY-SETUP.md section 2).
 *
 *   npm run db:grants -w @resolve/api -- --prefix 4Bxxxx --database resolve
 *
 * prints the SQL to create `resolve_migrate` (DDL + DML on the database, used only by
 * `npm run db:migrate`) and `resolve_app` (the API: SELECT/INSERT/UPDATE/DELETE per table, and
 * only SELECT/INSERT on the append-only audit log, so even raw SQL in the API cannot rewrite the
 * trail). Grants are per table because a table-level REVOKE cannot narrow a database-level GRANT.
 * Re-run it after a migration adds a table, and apply the new GRANT lines. Nothing is executed.
 */

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
};
const prefix = opt('prefix', '');
const database = opt('database', 'resolve');
if (!/^[A-Za-z0-9_]+$/.test(database)) throw new Error('--database: letters, digits, underscore');
if (prefix && !/^[A-Za-z0-9]+$/.test(prefix)) throw new Error('--prefix: letters and digits');
const user = (name: string) => `'${prefix ? `${prefix}.` : ''}${name}'`;

/** Tables the API uses (the migration bookkeeping tables belong to the migration user only). */
const appTables = (): string[] =>
  Object.keys(TABLE_SCOPES).filter((t) => !t.startsWith('kysely_migration'));

const lines = [
  `-- Run as the cluster admin (TiDB: <prefix>.root) in the SQL editor. Choose two passwords.`,
  `CREATE USER IF NOT EXISTS ${user('resolve_migrate')} IDENTIFIED BY '<MIGRATE_PASSWORD>';`,
  `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES, LOCK TABLES ON ${database}.* TO ${user('resolve_migrate')};`,
  `CREATE USER IF NOT EXISTS ${user('resolve_app')} IDENTIFIED BY '<APP_PASSWORD>';`,
  ...appTables().map((t) =>
    APPEND_ONLY_TABLES.has(t)
      ? `GRANT SELECT, INSERT ON ${database}.${t} TO ${user('resolve_app')};`
      : `GRANT SELECT, INSERT, UPDATE, DELETE ON ${database}.${t} TO ${user('resolve_app')};`,
  ),
  `SHOW GRANTS FOR ${user('resolve_app')};`,
];
process.stdout.write(`${lines.join('\n')}\n`);
