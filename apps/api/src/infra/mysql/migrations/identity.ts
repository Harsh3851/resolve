import { sql, type Kysely, type Migration } from 'kysely';

/*
 * Phase 2 identity/tenancy tables. Rules (ARCHITECTURE 3.1, ADR-0003):
 * - one DDL statement per migration (MySQL/TiDB DDL is not transactional);
 * - ids CHAR(26) ascii_bin, token hashes BINARY(32), emails utf8mb4_bin holding the canonical
 *   (trimmed, NFC, lower-cased) address: case-insensitive and accent-sensitive by construction,
 *   portable to TiDB, which has no utf8mb4_0900_as_ci collation;
 * - TiDB-compatible only: no triggers, CHECK constraints, generated columns, spatial or
 *   full-text indexes; ENUM, JSON, datetime(3) and foreign keys (TiDB >= 6.6) are fine.
 */

const ID = sql.raw('CHAR(26) CHARACTER SET ascii COLLATE ascii_bin');
const EMAIL = sql.raw('VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
const ROLE = sql.raw("ENUM('owner','admin','agent','viewer')");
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

export const createWorkspaces = createTable(
  'workspaces',
  sql`CREATE TABLE workspaces (
    id ${ID} NOT NULL,
    name ${TEXT(100)} NOT NULL,
    slug ${ASCII(48)} NOT NULL,
    plan ${ASCII(32)} NOT NULL DEFAULT 'free',
    ai_daily_quota INT UNSIGNED NOT NULL DEFAULT 200,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    deleted_at DATETIME(3) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_workspaces_slug (slug)
  ) ${TABLE_OPTS}`,
);

export const createUsers = createTable(
  'users',
  sql`CREATE TABLE users (
    id ${ID} NOT NULL,
    email ${EMAIL} NOT NULL,
    password_hash ${ASCII(255)} NOT NULL,
    display_name ${TEXT(100)} NOT NULL,
    email_verified_at DATETIME(3) NULL,
    disabled_at DATETIME(3) NULL,
    password_changed_at DATETIME(3) NOT NULL,
    last_workspace_id ${ID} NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_users_email (email),
    KEY idx_users_last_workspace (last_workspace_id),
    CONSTRAINT fk_users_last_workspace FOREIGN KEY (last_workspace_id)
      REFERENCES workspaces (id) ON DELETE SET NULL
  ) ${TABLE_OPTS}`,
);

export const createMemberships = createTable(
  'memberships',
  sql`CREATE TABLE memberships (
    workspace_id ${ID} NOT NULL,
    user_id ${ID} NOT NULL,
    role ${ROLE} NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (workspace_id, user_id),
    KEY idx_memberships_user (user_id),
    CONSTRAINT fk_memberships_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE,
    CONSTRAINT fk_memberships_user FOREIGN KEY (user_id)
      REFERENCES users (id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
);

export const createInvites = createTable(
  'invites',
  sql`CREATE TABLE invites (
    id ${ID} NOT NULL,
    workspace_id ${ID} NOT NULL,
    email ${EMAIL} NOT NULL,
    role ${ROLE} NOT NULL,
    token_hash BINARY(32) NOT NULL,
    invited_by ${ID} NULL,
    expires_at DATETIME(3) NOT NULL,
    accepted_at DATETIME(3) NULL,
    accepted_by ${ID} NULL,
    revoked_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_invites_token_hash (token_hash),
    KEY idx_invites_workspace_email (workspace_id, email),
    KEY idx_invites_workspace_created (workspace_id, created_at),
    KEY idx_invites_invited_by (invited_by),
    KEY idx_invites_accepted_by (accepted_by),
    CONSTRAINT fk_invites_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE,
    CONSTRAINT fk_invites_invited_by FOREIGN KEY (invited_by)
      REFERENCES users (id) ON DELETE SET NULL,
    CONSTRAINT fk_invites_accepted_by FOREIGN KEY (accepted_by)
      REFERENCES users (id) ON DELETE SET NULL
  ) ${TABLE_OPTS}`,
);

export const createRefreshTokens = createTable(
  'refresh_tokens',
  sql`CREATE TABLE refresh_tokens (
    id ${ID} NOT NULL,
    user_id ${ID} NOT NULL,
    family_id ${ID} NOT NULL,
    family_created_at DATETIME(3) NOT NULL,
    token_hash BINARY(32) NOT NULL,
    parent_id ${ID} NULL,
    expires_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    revoked_at DATETIME(3) NULL,
    revoke_reason ${ASCII(32)} NULL,
    user_agent ${TEXT(255)} NULL,
    ip ${ASCII(45)} NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_refresh_tokens_hash (token_hash),
    KEY idx_refresh_tokens_family (family_id),
    KEY idx_refresh_tokens_user_revoked (user_id, revoked_at),
    CONSTRAINT fk_refresh_tokens_user FOREIGN KEY (user_id)
      REFERENCES users (id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
);

export const createEmailTokens = createTable(
  'email_tokens',
  sql`CREATE TABLE email_tokens (
    id ${ID} NOT NULL,
    user_id ${ID} NOT NULL,
    purpose ENUM('verify_email','reset_password') NOT NULL,
    token_hash BINARY(32) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    used_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_email_tokens_hash (token_hash),
    KEY idx_email_tokens_user_purpose (user_id, purpose),
    CONSTRAINT fk_email_tokens_user FOREIGN KEY (user_id)
      REFERENCES users (id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
);

export const createApiKeys = createTable(
  'api_keys',
  sql`CREATE TABLE api_keys (
    id ${ID} NOT NULL,
    workspace_id ${ID} NOT NULL,
    kind ENUM('server','widget_public') NOT NULL,
    name ${TEXT(100)} NOT NULL,
    prefix ${ASCII(16)} NOT NULL,
    key_hash BINARY(32) NOT NULL,
    scopes JSON NOT NULL,
    allowed_origins JSON NOT NULL,
    created_by ${ID} NULL,
    created_at DATETIME(3) NOT NULL,
    last_used_at DATETIME(3) NULL,
    revoked_at DATETIME(3) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_api_keys_hash (key_hash),
    KEY idx_api_keys_workspace (workspace_id, created_at),
    KEY idx_api_keys_created_by (created_by),
    CONSTRAINT fk_api_keys_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE,
    CONSTRAINT fk_api_keys_created_by FOREIGN KEY (created_by)
      REFERENCES users (id) ON DELETE SET NULL
  ) ${TABLE_OPTS}`,
);

/*
 * Append-only: no foreign keys (entries outlive users/workspaces and are never rewritten by
 * cascades); UPDATE/DELETE are rejected by AppendOnlyPlugin outside the system scope.
 */
export const createAuditLogs = createTable(
  'audit_logs',
  sql`CREATE TABLE audit_logs (
    id ${ID} NOT NULL,
    workspace_id ${ID} NULL,
    actor_type ENUM('user','api_key','system','anonymous') NOT NULL,
    actor_id ${ID} NULL,
    action ${ASCII(64)} NOT NULL,
    target_type ${ASCII(32)} NULL,
    target_id ${ASCII(64)} NULL,
    meta JSON NOT NULL,
    ip ${ASCII(45)} NULL,
    user_agent ${TEXT(255)} NULL,
    request_id ${ASCII(128)} NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_audit_workspace_id (workspace_id, id),
    KEY idx_audit_workspace_action (workspace_id, action, id),
    KEY idx_audit_actor (actor_id, id)
  ) ${TABLE_OPTS}`,
);

/*
 * Phase 2 review L9: `familyLiveToken` (every session-cache miss) and the live-session cap read
 * a family's unrevoked, unexpired rows; this index serves them without scanning the family.
 */
export const addRefreshFamilyLiveIndex: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`CREATE INDEX idx_refresh_tokens_family_live
      ON refresh_tokens (family_id, revoked_at, expires_at)`.execute(db);
  },
  async down(db: Kysely<unknown>) {
    await sql`DROP INDEX idx_refresh_tokens_family_live ON refresh_tokens`.execute(db);
  },
};

/* Re-review RL2: keyset pages (`WHERE workspace_id = ? AND id < ? ORDER BY id DESC`). */
export const addInvitesWorkspaceIdIndex: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`CREATE INDEX idx_invites_workspace_id ON invites (workspace_id, id)`.execute(db);
  },
  async down(db: Kysely<unknown>) {
    await sql`DROP INDEX idx_invites_workspace_id ON invites`.execute(db);
  },
};

export const addApiKeysWorkspaceIdIndex: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`CREATE INDEX idx_api_keys_workspace_id ON api_keys (workspace_id, id)`.execute(db);
  },
  async down(db: Kysely<unknown>) {
    await sql`DROP INDEX idx_api_keys_workspace_id ON api_keys`.execute(db);
  },
};
