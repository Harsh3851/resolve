import type { ColumnType, JSONColumnType } from 'kysely';

/** Row types of the Phase 5 tables (migrations/ai.ts). */
type Timestamp = ColumnType<Date, Date, Date>;
type NullableTimestamp = ColumnType<Date | null, Date | null | undefined, Date | null>;
/** TINYINT(1) flags: 1 on, 0 off. */
type Flag = ColumnType<number, number | undefined, number>;

export interface AiSettingsTable {
  workspace_id: string;
  ai_enabled: Flag;
  consent_by: ColumnType<string | null, string | null | undefined, string | null>;
  consent_at: NullableTimestamp;
  consent_version: ColumnType<string | null, string | null | undefined, string | null>;
  allowed_providers: JSONColumnType<string[]>;
  gemini_opt_in: Flag;
  workers_ai_opt_in: Flag;
  auto_triage: Flag;
  drafts_enabled: Flag;
  tools_enabled: Flag;
  pii_redaction: Flag;
  log_retention_days: ColumnType<number, number | undefined, number>;
  categories: JSONColumnType<string[]>;
  priority_rubric: ColumnType<string | null, string | null | undefined, string | null>;
  /** JSON: [{ provider, by, at (ISO), version }] for the current opt-ins. */
  provider_consents: ColumnType<unknown, string | null | undefined, string | null>;
  /** JSON array of domains drafts may link to. */
  link_domains: ColumnType<unknown, string | null | undefined, string | null>;
  updated_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ToolConfigsTable {
  id: string;
  workspace_id: string;
  tool: 'get_order_status';
  endpoint_url: string;
  allowed_host: string;
  signing_secret_enc: string;
  timeout_ms: number;
  enabled: Flag;
  updated_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface UsageCountersTable {
  workspace_id: string;
  /** DATE, written as `YYYY-MM-DD`. */
  day: ColumnType<Date | string, string, string>;
  metric: string;
  /** BIGINT (mysql2 returns big numbers as strings; read through Number()). */
  count: ColumnType<number, number | undefined, number>;
}

export interface AiSchema {
  ai_settings: AiSettingsTable;
  tool_configs: ToolConfigsTable;
  usage_counters: UsageCountersTable;
}
