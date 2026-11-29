import type { ColumnType, JSONColumnType } from 'kysely';
import type { Role } from '@resolve/shared';

/**
 * Row types of the identity/tenancy tables (Phase 2 migrations). Timestamps are UTC
 * `datetime(3)`; ids are ULIDs; token hashes are SHA-256 `BINARY(32)` (Buffer).
 */
type Timestamp = ColumnType<Date, Date, Date>;
type NullableTimestamp = ColumnType<Date | null, Date | null | undefined, Date | null>;

export interface WorkspacesTable {
  id: string;
  name: string;
  slug: string;
  plan: ColumnType<string, string | undefined, string>;
  ai_daily_quota: ColumnType<number, number | undefined, number>;
  created_at: Timestamp;
  updated_at: Timestamp;
  deleted_at: NullableTimestamp;
}

export interface UsersTable {
  id: string;
  /** Canonical (trimmed, NFC, lower-case) address, `utf8mb4_bin`. */
  email: string;
  password_hash: string;
  display_name: string;
  email_verified_at: NullableTimestamp;
  disabled_at: NullableTimestamp;
  password_changed_at: Timestamp;
  last_workspace_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface MembershipsTable {
  workspace_id: string;
  user_id: string;
  role: Role;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface InvitesTable {
  id: string;
  workspace_id: string;
  email: string;
  role: Role;
  token_hash: Buffer;
  invited_by: string | null;
  expires_at: Timestamp;
  accepted_at: NullableTimestamp;
  accepted_by: ColumnType<string | null, string | null | undefined, string | null>;
  revoked_at: NullableTimestamp;
  created_at: Timestamp;
}

export type RevokeReason =
  | 'replaced'
  | 'logout'
  | 'logout_all'
  | 'reuse_detected'
  | 'password_changed'
  | 'password_reset'
  | 'session_revoked'
  | 'family_expired'
  | 'user_disabled';

export interface RefreshTokensTable {
  id: string;
  user_id: string;
  family_id: string;
  family_created_at: Timestamp;
  token_hash: Buffer;
  parent_id: string | null;
  expires_at: Timestamp;
  created_at: Timestamp;
  revoked_at: NullableTimestamp;
  revoke_reason: ColumnType<
    RevokeReason | null,
    RevokeReason | null | undefined,
    RevokeReason | null
  >;
  user_agent: string | null;
  ip: string | null;
}

export type EmailTokenPurpose = 'verify_email' | 'reset_password';

export interface EmailTokensTable {
  id: string;
  user_id: string;
  purpose: EmailTokenPurpose;
  token_hash: Buffer;
  expires_at: Timestamp;
  used_at: NullableTimestamp;
  created_at: Timestamp;
}

export interface ApiKeysTable {
  id: string;
  workspace_id: string;
  kind: 'server' | 'widget_public';
  name: string;
  prefix: string;
  key_hash: Buffer;
  scopes: JSONColumnType<string[]>;
  allowed_origins: JSONColumnType<string[]>;
  created_by: string | null;
  created_at: Timestamp;
  last_used_at: NullableTimestamp;
  revoked_at: NullableTimestamp;
}

export interface AuditLogsTable {
  id: string;
  workspace_id: string | null;
  actor_type: 'user' | 'api_key' | 'system' | 'anonymous';
  actor_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  meta: JSONColumnType<Record<string, unknown>>;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  created_at: Timestamp;
}

export interface IdentitySchema {
  workspaces: WorkspacesTable;
  users: UsersTable;
  memberships: MembershipsTable;
  invites: InvitesTable;
  refresh_tokens: RefreshTokensTable;
  email_tokens: EmailTokensTable;
  api_keys: ApiKeysTable;
  audit_logs: AuditLogsTable;
}
