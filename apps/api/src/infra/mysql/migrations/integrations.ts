import { sql, type Kysely, type Migration } from 'kysely';

/*
 * Phase 6 relational table: outbound webhook endpoints (ADR-0013). Pre-classified as a tenant
 * table in TABLE_SCOPES. Secrets are AES-256-GCM ciphertext (SecretBox, AAD bound to the row);
 * during a rotation the previous secret keeps signing until `previous_secret_expires_at`.
 */

const ID = sql.raw('CHAR(26) CHARACTER SET ascii COLLATE ascii_bin');
const TEXT = (n: number) =>
  sql.raw(`VARCHAR(${n}) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const ASCII = (n: number) => sql.raw(`VARCHAR(${n}) CHARACTER SET ascii COLLATE ascii_bin`);
const TABLE_OPTS = sql.raw('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci');

export const createWebhookEndpoints: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`CREATE TABLE webhook_endpoints (
      id ${ID} NOT NULL,
      workspace_id ${ID} NOT NULL,
      url ${TEXT(2048)} NOT NULL,
      description ${TEXT(200)} NULL,
      events JSON NOT NULL,
      secret_enc ${ASCII(512)} NOT NULL,
      previous_secret_enc ${ASCII(512)} NULL,
      previous_secret_expires_at DATETIME(3) NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      consecutive_failures INT NOT NULL DEFAULT 0,
      disabled_reason ENUM('gone','failing','manual') NULL,
      disabled_at DATETIME(3) NULL,
      created_by ${ID} NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_webhook_endpoints_workspace (workspace_id, enabled),
      KEY idx_webhook_endpoints_created_by (created_by),
      CONSTRAINT fk_webhook_endpoints_workspace FOREIGN KEY (workspace_id)
        REFERENCES workspaces (id) ON DELETE CASCADE,
      CONSTRAINT fk_webhook_endpoints_created_by FOREIGN KEY (created_by)
        REFERENCES users (id) ON DELETE SET NULL
    ) ${TABLE_OPTS}`.execute(db);
  },
  async down(db: Kysely<unknown>) {
    await sql`DROP TABLE webhook_endpoints`.execute(db);
  },
};
