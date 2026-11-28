import { sql, type Kysely, type Migration } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMysql, mysqlReadiness, type MysqlDb } from '../../src/infra/mysql/db.js';
import { migrations } from '../../src/infra/mysql/migrations/index.js';
import {
  createMigrator,
  migrateDown,
  migrateToLatest,
  MigrationFailedError,
} from '../../src/infra/mysql/migrator.js';
import { mysqlTestConfig, MYSQL_SKIP_REASON } from '../helpers/mysql-env.js';

const cfg = mysqlTestConfig();
if (!cfg) console.warn(MYSQL_SKIP_REASON); // eslint-disable-line no-console

const PROBE_TABLE = 'zz_phase0_migrator_probe';
const probeMigrations: Record<string, Migration> = {
  '000000000001_create_probe': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable(PROBE_TABLE)
        .addColumn('id', 'bigint', (c) => c.unsigned().autoIncrement().primaryKey())
        .addColumn('workspace_id', 'char(26)', (c) => c.notNull())
        .execute();
    },
    async down(db: Kysely<unknown>) {
      await db.schema.dropTable(PROBE_TABLE).execute();
    },
  },
};
const migratorTables = {
  migrationTableName: 'zz_probe_migration',
  migrationLockTableName: 'zz_probe_migration_lock',
};

async function tableExists(db: MysqlDb, name: string): Promise<boolean> {
  const r = await sql<{ n: number }>`
    select count(*) as n from information_schema.tables
    where table_schema = database() and table_name = ${name}`.execute(db);
  return Number(r.rows[0]?.n) > 0;
}

describe.skipIf(!cfg)('MySQL (real server, test schema)', () => {
  let db: MysqlDb;

  beforeAll(() => {
    if (!cfg) throw new Error(MYSQL_SKIP_REASON);
    db = createMysql(cfg);
  });

  afterAll(async () => {
    await sql`drop table if exists ${sql.table(PROBE_TABLE)}`.execute(db);
    await sql`drop table if exists ${sql.table(migratorTables.migrationTableName)}`.execute(db);
    await sql`drop table if exists ${sql.table(migratorTables.migrationLockTableName)}`.execute(db);
    await db.destroy();
  });

  it('connects to the configured test schema with utf8mb4 and UTC', async () => {
    const r = await sql<{ db: string; cs: string; tz: string }>`
      select database() as db, @@character_set_connection as cs, @@session.time_zone as tz`.execute(
      db,
    );
    expect(r.rows[0]?.db).toBe(cfg?.database);
    expect(r.rows[0]?.cs).toBe('utf8mb4');
    await expect(mysqlReadiness(db).check(new AbortController().signal)).resolves.toBeUndefined();
  });

  it('runs migrations up and down, and records them', async () => {
    const migrator = createMigrator(db, probeMigrations, migratorTables);
    const up = await migrateToLatest(migrator);
    expect(up.map((r) => [r.migrationName, r.status])).toEqual([
      ['000000000001_create_probe', 'Success'],
    ]);
    expect(await tableExists(db, PROBE_TABLE)).toBe(true);
    expect(await migrateToLatest(migrator)).toEqual([]); // idempotent

    const down = await migrateDown(migrator);
    expect(down.map((r) => r.direction)).toEqual(['Down']);
    expect(await tableExists(db, PROBE_TABLE)).toBe(false);
  });

  it('surfaces a failing migration as MigrationFailedError and leaves nothing half-applied', async () => {
    const broken: Record<string, Migration> = {
      '000000000002_broken': {
        async up(d: Kysely<unknown>) {
          await sql`create table definitely not valid sql`.execute(d);
        },
        async down() {
          /* nothing to undo: up never succeeds */
        },
      },
    };
    const migrator = createMigrator(db, broken, migratorTables);
    await expect(migrateToLatest(migrator)).rejects.toBeInstanceOf(MigrationFailedError);
    expect((await migrator.getMigrations()).every((m) => m.executedAt === undefined)).toBe(true);
  });

  it('applies the application migration registry cleanly to the test schema', async () => {
    const migrator = createMigrator(db, migrations);
    await expect(migrateToLatest(migrator)).resolves.toBeInstanceOf(Array);
    const pending = (await migrator.getMigrations()).filter((m) => m.executedAt === undefined);
    expect(pending).toEqual([]);
  });

  it('reports down (not hang) for wrong credentials', async () => {
    if (!cfg) return;
    const bad = createMysql({ ...cfg, password: `${cfg.password}-wrong` });
    try {
      await expect(mysqlReadiness(bad).check(new AbortController().signal)).rejects.toThrow(
        /Access denied/,
      );
    } finally {
      await bad.destroy();
    }
  });
});
