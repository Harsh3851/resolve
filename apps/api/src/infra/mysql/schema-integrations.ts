import type { ColumnType, JSONColumnType } from 'kysely';
import type { WebhookEventType } from '@resolve/shared';

/** Row types of the Phase 6 tables (migrations/integrations.ts). */
type Timestamp = ColumnType<Date, Date, Date>;
type NullableTimestamp = ColumnType<Date | null, Date | null | undefined, Date | null>;

export interface WebhookEndpointsTable {
  id: string;
  workspace_id: string;
  url: string;
  description: string | null;
  events: JSONColumnType<WebhookEventType[]>;
  secret_enc: string;
  previous_secret_enc: ColumnType<string | null, string | null | undefined, string | null>;
  previous_secret_expires_at: NullableTimestamp;
  enabled: ColumnType<number, number | undefined, number>;
  consecutive_failures: ColumnType<number, number | undefined, number>;
  disabled_reason: ColumnType<
    'gone' | 'failing' | 'manual' | null,
    'gone' | 'failing' | 'manual' | null | undefined,
    'gone' | 'failing' | 'manual' | null
  >;
  disabled_at: NullableTimestamp;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface IntegrationsSchema {
  webhook_endpoints: WebhookEndpointsTable;
}
