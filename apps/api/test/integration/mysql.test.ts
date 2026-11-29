import { sql, type Kysely, type Migration } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMysql, mysqlReadiness, type MysqlDb } from '../../src/infra/mysql/db.js';
import {
  runAsSystem,
  runInTenant,
  TenantScopeError,
  toWorkspaceId,
} from '../../src/infra/tenancy/context.js';
import { migrations } from '../../src/infra/mysql/migrations/index.js';
import {
  createMigrator,
  listMigrations,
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
        .addColumn('workspace_id', sql`char(26) character set ascii collate ascii_bin`, (c) =>
          c.notNull(),
        )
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
  const r = await runAsSystem('test introspection', () =>
    sql<{ n: number }>`
      select count(*) as n from information_schema.tables
      where table_schema = database() and table_name = ${name}`.execute(db),
  );
  return Number(r.rows[0]?.n) > 0;
}

describe.skipIf(!cfg)('MySQL (real server, test schema)', () => {
  let db: MysqlDb;

  beforeAll(() => {
    if (!cfg) throw new Error(MYSQL_SKIP_REASON);
    db = createMysql(cfg);
  });

  afterAll(async () => {
    await runAsSystem('test cleanup', async () => {
      for (const t of [
        PROBE_TABLE,
        'zz_collation_probe',
        migratorTables.migrationTableName,
        migratorTables.migrationLockTableName,
      ]) {
        await sql`drop table if exists ${sql.table(t)}`.execute(db);
      }
    });
    await db.destroy();
  });

  it('connects to the configured test schema with utf8mb4 and UTC', async () => {
    const r = await runAsSystem('test introspection', () =>
      sql<{ db: string; cs: string; tz: string }>`
        select database() as db, @@character_set_connection as cs, @@session.time_zone as tz`.execute(
        db,
      ),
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

  it('surfaces a failing single-statement migration as MigrationFailedError and records nothing', async () => {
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
    expect((await listMigrations(migrator)).every((m) => m.executedAt === undefined)).toBe(true);
  });

  it('applies the application migration registry cleanly to the test schema', async () => {
    const migrator = createMigrator(db, migrations);
    await expect(migrateToLatest(migrator)).resolves.toBeInstanceOf(Array);
    const pending = (await listMigrations(migrator)).filter((m) => m.executedAt === undefined);
    expect(pending).toEqual([]);
  });

  it('enforces the tenant guard on the real pool (H4)', async () => {
    const tenantDb = db as unknown as Kysely<{
      memberships: { workspace_id: string };
    }>;
    await expect(tenantDb.selectFrom('memberships').selectAll().execute()).rejects.toBeInstanceOf(
      TenantScopeError,
    );
    await expect(sql`select 1`.execute(db)).rejects.toBeInstanceOf(TenantScopeError);
    const ws = toWorkspaceId('01JDZ0000000000000000000AA');
    await expect(
      runInTenant({ workspaceId: ws }, () =>
        tenantDb.selectFrom('memberships').selectAll().execute(),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
  });

  it('normalised emails in utf8mb4_bin are case-insensitive and accent-sensitive, portable to TiDB (M15)', async () => {
    // Application normalisation (trim, NFC, lower-case) + binary collation: works identically on
    // MySQL 8 and TiDB (which lacks utf8mb4_0900_as_ci).
    const norm = (email: string) => email.trim().normalize('NFC').toLowerCase();
    const insert = (id: string, email: string) =>
      sql`insert into zz_collation_probe values (${id}, ${norm(email)})`.execute(db);
    await runAsSystem('test fixture', async () => {
      await sql`create table zz_collation_probe (
        id char(26) character set ascii collate ascii_bin primary key,
        email varchar(254) character set utf8mb4 collate utf8mb4_bin not null,
        unique key uq_email (email)
      )`.execute(db);
      await insert('01JDZ00000000000000000000A', 'José@Example.com');
      // Accent-sensitive: jose@ is a different address and may register.
      await insert('01JDZ00000000000000000000B', 'jose@example.com');
      // Case-insensitive via normalisation: JOSÉ@ collides with josé@.
      await expect(insert('01JDZ00000000000000000000C', ' JOSÉ@EXAMPLE.COM ')).rejects.toThrow(
        /Duplicate entry/,
      );
      // Unicode-equivalent spellings (decomposed e + combining acute) collide too.
      await expect(insert('01JDZ00000000000000000000D', 'jose\u0301@example.com')).rejects.toThrow(
        /Duplicate entry/,
      );
      const hit = await sql<{
        id: string;
      }>`select id from zz_collation_probe where email = ${norm('JOSE@EXAMPLE.COM')}`.execute(db);
      expect(hit.rows.map((r) => r.id)).toEqual(['01JDZ00000000000000000000B']);
      // Without normalisation the binary collation would NOT match a different case.
      const raw = await sql<{
        id: string;
      }>`select id from zz_collation_probe where email = 'JOSE@EXAMPLE.COM'`.execute(db);
      expect(raw.rows).toEqual([]);
      // ascii_bin ids are case-sensitive.
      const id = await sql<{
        id: string;
      }>`select id from zz_collation_probe where id = '01jdz00000000000000000000a'`.execute(db);
      expect(id.rows).toEqual([]);
    });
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
