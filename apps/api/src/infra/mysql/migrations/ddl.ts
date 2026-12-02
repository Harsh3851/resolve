import { sql, type Kysely, type Migration, type RawBuilder } from 'kysely';

/*
 * Re-runnable DDL steps for the migration registry.
 *
 * MySQL and TiDB commit each DDL statement on its own, and Kysely records a migration only after
 * its `up` returned. A `db:migrate` killed in between (deploy timeout, OOM, lost connection)
 * leaves the change applied but unrecorded, and the next run used to fail for ever on the same
 * step (`Duplicate column name`, `Table ... already exists`, `Duplicate key name`). Each helper
 * looks the object up in information_schema first and skips a statement whose effect is already
 * there, so re-running records the step without repeating it; `down` likewise skips what is
 * already gone. information_schema (not `ADD COLUMN IF NOT EXISTS` / `CREATE INDEX IF NOT
 * EXISTS`) because MySQL 8 has neither; it works the same on TiDB.
 *
 * Each migration still runs exactly one DDL statement, and the statement itself is unchanged, so
 * a fresh schema is built exactly as before. The check is by name: an object that exists with a
 * different definition is not repaired (that is a manual change, not an interrupted migration).
 */

type Db = Kysely<unknown>;

async function found(db: Db, query: RawBuilder<{ n: number | string }>): Promise<boolean> {
  const r = await query.execute(db);
  return Number(r.rows[0]?.n ?? 0) > 0;
}

export function tableExists(db: Db, table: string): Promise<boolean> {
  return found(
    db,
    sql<{ n: number | string }>`SELECT COUNT(*) AS n FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name = ${table}`,
  );
}

export function columnExists(db: Db, table: string, column: string): Promise<boolean> {
  return found(
    db,
    sql<{ n: number | string }>`SELECT COUNT(*) AS n FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ${table} AND column_name = ${column}`,
  );
}

export function indexExists(db: Db, table: string, index: string): Promise<boolean> {
  return found(
    db,
    sql<{ n: number | string }>`SELECT COUNT(*) AS n FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = ${table} AND index_name = ${index}`,
  );
}

/**
 * The existence check looks up `name` but runs `ddl`: refuses a statement that does not create
 * exactly that table, so a mismatch cannot make the step skip a table it never created.
 */
function assertCreates(db: Db, name: string, ddl: RawBuilder<unknown>): void {
  const statement = ddl.compile(db).sql;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (
    !new RegExp(`^\\s*CREATE\\s+TABLE\\s+(\`${escaped}\`|${escaped})[\\s(]`, 'i').test(statement)
  ) {
    throw new Error(`createTable('${name}'): the DDL does not start with CREATE TABLE ${name}`);
  }
}

/**
 * `CREATE TABLE <name> (...)`, skipped when the table exists; down drops it if present. (The
 * column and index helpers below build their statements from the names they check, so only this
 * one needs the guard.)
 */
export function createTable(name: string, ddl: RawBuilder<unknown>): Migration {
  return {
    async up(db: Db) {
      assertCreates(db, name, ddl);
      if (await tableExists(db, name)) return;
      await ddl.execute(db);
    },
    async down(db: Db) {
      await sql`DROP TABLE IF EXISTS ${sql.table(name)}`.execute(db);
    },
  };
}

/** `ALTER TABLE <table> ADD COLUMN <column> <definition>`, skipped when the column exists. */
export function addColumn(
  table: string,
  column: string,
  definition: RawBuilder<unknown>,
): Migration {
  return {
    async up(db: Db) {
      if (await columnExists(db, table, column)) return;
      await sql`ALTER TABLE ${sql.table(table)} ADD COLUMN ${sql.id(column)} ${definition}`.execute(
        db,
      );
    },
    async down(db: Db) {
      if (!(await columnExists(db, table, column))) return;
      await sql`ALTER TABLE ${sql.table(table)} DROP COLUMN ${sql.id(column)}`.execute(db);
    },
  };
}

/** `CREATE INDEX <index> ON <table> (<columns>)`, skipped when the index exists. */
export function addIndex(table: string, index: string, columns: readonly string[]): Migration {
  return {
    async up(db: Db) {
      if (await indexExists(db, table, index)) return;
      await sql`CREATE INDEX ${sql.id(index)} ON ${sql.table(table)} (${sql.join(
        columns.map((c) => sql.id(c)),
      )})`.execute(db);
    },
    async down(db: Db) {
      if (!(await indexExists(db, table, index))) return;
      await sql`DROP INDEX ${sql.id(index)} ON ${sql.table(table)}`.execute(db);
    },
  };
}
