import { sql, type Kysely, type Migration } from 'kysely';

/*
 * Phase 3 relational tables (channels, SLA policies). Same rules as identity.ts: one DDL per
 * migration, ULID ids as CHAR(26) ascii_bin, secrets as SHA-256 BINARY(32) or AES-GCM ciphertext,
 * TiDB-compatible types only. Both tables were pre-classified as tenant tables in TABLE_SCOPES.
 */

const ID = sql.raw('CHAR(26) CHARACTER SET ascii COLLATE ascii_bin');
const EMAIL = sql.raw('VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
const TEXT = (n: number) =>
  sql.raw(`VARCHAR(${n}) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const ASCII = (n: number) => sql.raw(`VARCHAR(${n}) CHARACTER SET ascii COLLATE ascii_bin`);
const TABLE_OPTS = sql.raw('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci');

function createTable(name: string, ddl: ReturnType<typeof sql>): Migration {
  return {
    async up(db: Kysely<unknown>) {
      await ddl.execute(db);
    },
    async down(db: Kysely<unknown>) {
      await sql`DROP TABLE ${sql.table(name)}`.execute(db);
    },
  };
}

/*
 * An email channel is a support address of a workspace: the public plus-address key of the
 * shared IMAP inbox (`address_key`, public by nature: it is in every customer's To header) and,
 * optionally, a paid-provider webhook authenticated by a secret route key (stored as SHA-256),
 * basic-auth credentials (password stored as SHA-256) and, for Mailgun, the encrypted signing key.
 */
export const createChannels = createTable(
  'channels',
  sql`CREATE TABLE channels (
    id ${ID} NOT NULL,
    workspace_id ${ID} NOT NULL,
    type ENUM('email','widget') NOT NULL,
    name ${TEXT(100)} NOT NULL,
    address_key ${ASCII(48)} NOT NULL,
    route_key_hash BINARY(32) NULL,
    webhook_provider ENUM('postmark','sendgrid','mailgun') NULL,
    provider_address ${EMAIL} NULL,
    basic_auth_user ${ASCII(64)} NULL,
    basic_auth_hash BINARY(32) NULL,
    signing_secret_enc ${ASCII(512)} NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    created_by ${ID} NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_channels_address_key (address_key),
    UNIQUE KEY uq_channels_route_key (route_key_hash),
    KEY idx_channels_workspace (workspace_id, type),
    KEY idx_channels_created_by (created_by),
    CONSTRAINT fk_channels_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE,
    CONSTRAINT fk_channels_created_by FOREIGN KEY (created_by)
      REFERENCES users (id) ON DELETE SET NULL
  ) ${TABLE_OPTS}`,
);

export const createSlaPolicies = createTable(
  'sla_policies',
  sql`CREATE TABLE sla_policies (
    id ${ID} NOT NULL,
    workspace_id ${ID} NOT NULL,
    priority ENUM('low','normal','high','urgent') NOT NULL,
    first_response_mins INT UNSIGNED NOT NULL,
    resolution_mins INT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_sla_policies_priority (workspace_id, priority),
    CONSTRAINT fk_sla_policies_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
);
