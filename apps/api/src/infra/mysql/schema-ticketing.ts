import type { ColumnType } from 'kysely';
import type { TicketPriority, WebhookProvider } from '@resolve/shared';

/** Row types of the Phase 3 tables (migrations/ticketing.ts). */
type Timestamp = ColumnType<Date, Date, Date>;

export interface ChannelsTable {
  id: string;
  workspace_id: string;
  type: 'email' | 'widget';
  name: string;
  address_key: string;
  route_key_hash: Buffer | null;
  webhook_provider: WebhookProvider | null;
  provider_address: string | null;
  basic_auth_user: string | null;
  basic_auth_hash: Buffer | null;
  signing_secret_enc: string | null;
  /** TINYINT(1): 1 enabled, 0 disabled. */
  enabled: ColumnType<number, number | undefined, number>;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface SlaPoliciesTable {
  id: string;
  workspace_id: string;
  priority: TicketPriority;
  first_response_mins: number;
  resolution_mins: number;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface TicketingSchema {
  channels: ChannelsTable;
  sla_policies: SlaPoliciesTable;
}
