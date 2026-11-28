import { Kysely, MysqlDialect, sql } from 'kysely';
import { createPool } from 'mysql2';
import type { Config } from '../../config/config.js';
import type { ReadinessCheck } from '../readiness.js';

/** Bookkeeping table maintained by the Kysely Migrator. */
export interface KyselyMigrationTable {
  name: string;
  timestamp: string;
}

/**
 * Typed schema of the relational store. Each migration that adds a table also adds its
 * row interface here (see docs/ARCHITECTURE.md "Data model").
 */
export interface Database {
  kysely_migration: KyselyMigrationTable;
}

export type MysqlDb = Kysely<Database>;

export function createMysql(cfg: Config['mysql']): MysqlDb {
  const pool = createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    connectionLimit: cfg.poolSize,
    waitForConnections: true,
    connectTimeout: 5_000,
    charset: 'utf8mb4_0900_ai_ci',
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true,
    enableKeepAlive: true,
  });
  return new Kysely<Database>({ dialect: new MysqlDialect({ pool }) });
}

export function mysqlReadiness(db: MysqlDb): ReadinessCheck {
  return {
    name: 'mysql',
    check: async () => {
      await sql`select 1`.execute(db);
    },
  };
}
