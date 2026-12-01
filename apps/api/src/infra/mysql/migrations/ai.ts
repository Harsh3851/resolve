import { sql, type Kysely, type Migration } from 'kysely';

/*
 * Phase 5 relational tables (AI settings and consent, tool configuration, usage counters). Same
 * rules as identity.ts: one DDL per migration, ULID ids as CHAR(26) ascii_bin, secrets as AES-GCM
 * ciphertext, TiDB-compatible types only. All three were pre-classified as tenant tables in
 * TABLE_SCOPES (ARCHITECTURE 3.1).
 */

const ID = sql.raw('CHAR(26) CHARACTER SET ascii COLLATE ascii_bin');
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
 * One row per workspace once AI settings were first saved (no row = defaults: AI off, Groq only,
 * redaction on). Consent is recorded when AI is enabled: who, when and which consent text.
 */
export const createAiSettings = createTable(
  'ai_settings',
  sql`CREATE TABLE ai_settings (
    workspace_id ${ID} NOT NULL,
    ai_enabled TINYINT(1) NOT NULL DEFAULT 0,
    consent_by ${ID} NULL,
    consent_at DATETIME(3) NULL,
    consent_version ${ASCII(40)} NULL,
    allowed_providers JSON NOT NULL,
    gemini_opt_in TINYINT(1) NOT NULL DEFAULT 0,
    workers_ai_opt_in TINYINT(1) NOT NULL DEFAULT 0,
    auto_triage TINYINT(1) NOT NULL DEFAULT 1,
    drafts_enabled TINYINT(1) NOT NULL DEFAULT 1,
    tools_enabled TINYINT(1) NOT NULL DEFAULT 0,
    pii_redaction TINYINT(1) NOT NULL DEFAULT 1,
    log_retention_days SMALLINT UNSIGNED NOT NULL DEFAULT 30,
    categories JSON NOT NULL,
    updated_by ${ID} NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (workspace_id),
    CONSTRAINT fk_ai_settings_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
);

/*
 * Agent tool endpoints (getOrderStatus). The host is pinned separately (the allowlist entry) and
 * requests are signed with a per-workspace secret stored encrypted.
 */
export const createToolConfigs = createTable(
  'tool_configs',
  sql`CREATE TABLE tool_configs (
    id ${ID} NOT NULL,
    workspace_id ${ID} NOT NULL,
    tool ENUM('get_order_status') NOT NULL,
    endpoint_url ${TEXT(500)} NOT NULL,
    allowed_host ${ASCII(253)} NOT NULL,
    signing_secret_enc ${ASCII(512)} NOT NULL,
    timeout_ms INT UNSIGNED NOT NULL DEFAULT 5000,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    updated_by ${ID} NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_tool_configs_tool (workspace_id, tool),
    CONSTRAINT fk_tool_configs_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
);

/** Workspace-specific priority guidance for triage (admin-written, shown to the model). */
export const addAiSettingsPriorityRubric: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`ALTER TABLE ai_settings ADD COLUMN priority_rubric ${TEXT(1000)} NULL`.execute(db);
  },
  async down(db: Kysely<unknown>) {
    await sql`ALTER TABLE ai_settings DROP COLUMN priority_rubric`.execute(db);
  },
};

/** Who opted the workspace into each extra provider, when, and under which consent text. */
export const addAiSettingsProviderConsents: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`ALTER TABLE ai_settings ADD COLUMN provider_consents JSON NULL`.execute(db);
  },
  async down(db: Kysely<unknown>) {
    await sql`ALTER TABLE ai_settings DROP COLUMN provider_consents`.execute(db);
  },
};

/** Domains drafts may link to (final check R1). */
export const addAiSettingsLinkDomains: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`ALTER TABLE ai_settings ADD COLUMN link_domains JSON NULL`.execute(db);
  },
  async down(db: Kysely<unknown>) {
    await sql`ALTER TABLE ai_settings DROP COLUMN link_domains`.execute(db);
  },
};

/** Per-workspace daily counters (AI operations and tokens); reservations are conditional updates. */
export const createUsageCounters = createTable(
  'usage_counters',
  sql`CREATE TABLE usage_counters (
    workspace_id ${ID} NOT NULL,
    day DATE NOT NULL,
    metric ${ASCII(32)} NOT NULL,
    count BIGINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, day, metric),
    CONSTRAINT fk_usage_counters_workspace FOREIGN KEY (workspace_id)
      REFERENCES workspaces (id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,
);
