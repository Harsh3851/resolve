import { readFileSync } from 'node:fs';
import { Kysely, MysqlDialect, sql } from 'kysely';
import { createPool, type SslOptions } from 'mysql2';
import type { Config } from '../../config/config.js';
import type { ReadinessCheck } from '../readiness.js';
import { runAsSystem } from '../tenancy/context.js';
import { AppendOnlyPlugin } from './append-only.js';
import type { AiSchema } from './schema-ai.js';
import type { IntegrationsSchema } from './schema-integrations.js';
import type { IdentitySchema } from './schema.js';
import type { TicketingSchema } from './schema-ticketing.js';
import { TABLE_SCOPES, TenantGuardPlugin, type TableRegistry } from './tenant-guard.js';

/** Bookkeeping table maintained by the Kysely Migrator. */
export interface KyselyMigrationTable {
  name: string;
  timestamp: string;
}

/**
 * Typed schema of the relational store. Each migration that adds a table also adds its
 * row interface here and classifies the table in TABLE_SCOPES (tenant-guard.ts).
 */
export interface Database
  extends IdentitySchema,
    TicketingSchema,
    AiSchema,
    IntegrationsSchema {
  kysely_migration: KyselyMigrationTable;
}

export type MysqlDb = Kysely<Database>;

function sslOptions(ssl: Config['mysql']['ssl']): SslOptions | undefined {
  if (ssl.mode === 'disabled') return undefined;
  if (ssl.mode === 'required') return { rejectUnauthorized: false };
  // Chain AND hostname verification; `system` uses Node's bundled public roots (TiDB Cloud).
  return {
    ...(ssl.ca === 'system' ? {} : { ca: readFileSync(ssl.ca, 'utf8') }),
    rejectUnauthorized: true,
    verifyIdentity: true,
  };
}

export function createMysql(cfg: Config['mysql'], registry: TableRegistry = TABLE_SCOPES): MysqlDb {
  const ssl = sslOptions(cfg.ssl);
  const pool = createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    connectionLimit: cfg.poolSize,
    waitForConnections: true,
    // Bounded wait queue: a stalled database sheds load instead of queueing forever.
    queueLimit: cfg.poolSize * 20,
    connectTimeout: 5_000,
    charset: 'utf8mb4_0900_ai_ci',
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true,
    enableKeepAlive: true,
    ...(ssl ? { ssl } : {}),
  });
  return new Kysely<Database>({
    dialect: new MysqlDialect({ pool }),
    plugins: [new TenantGuardPlugin(registry), new AppendOnlyPlugin()],
  });
}

export function mysqlReadiness(db: MysqlDb): ReadinessCheck {
  return {
    name: 'mysql',
    check: () =>
      runAsSystem('readiness probe', async () => {
        await sql`select 1`.execute(db);
      }),
  };
}
