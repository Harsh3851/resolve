import type { Migration } from 'kysely';
import {
  addApiKeysWorkspaceIdIndex,
  addInvitesWorkspaceIdIndex,
  addRefreshFamilyLiveIndex,
  createApiKeys,
  createAuditLogs,
  createEmailTokens,
  createInvites,
  createMemberships,
  createRefreshTokens,
  createUsers,
  createWorkspaces,
} from './identity.js';
import {
  addAiSettingsPriorityRubric,
  addAiSettingsLinkDomains,
  addAiSettingsProviderConsents,
  createAiSettings,
  createToolConfigs,
  createUsageCounters,
} from './ai.js';
import { createWebhookEndpoints } from './integrations.js';
import { createChannels, createSlaPolicies } from './ticketing.js';

/**
 * Ordered registry of MySQL migrations. Keys are `YYYYMMDDHHmm_snake_case_name` and sort
 * lexically in execution order. Each migration implements both `up` and `down`, runs exactly
 * one DDL statement and is re-runnable: it is built with the helpers of ddl.ts, which skip a
 * statement whose effect is already there (a run killed after the DDL but before Kysely recorded
 * it). An explicit registry (instead of a folder scan) keeps
 * migrations type-checked and works identically from src (tsx) and dist (node).
 */
export const migrations: Readonly<Record<string, Migration>> = {
  '202611281000_create_workspaces': createWorkspaces,
  '202611281001_create_users': createUsers,
  '202611281002_create_memberships': createMemberships,
  '202611281003_create_invites': createInvites,
  '202611281004_create_refresh_tokens': createRefreshTokens,
  '202611281005_create_email_tokens': createEmailTokens,
  '202611281006_create_api_keys': createApiKeys,
  '202611281007_create_audit_logs': createAuditLogs,
  '202611291400_refresh_tokens_family_live_index': addRefreshFamilyLiveIndex,
  '202611291800_invites_workspace_id_index': addInvitesWorkspaceIdIndex,
  '202611291801_api_keys_workspace_id_index': addApiKeysWorkspaceIdIndex,
  '202611291900_create_channels': createChannels,
  '202611291901_create_sla_policies': createSlaPolicies,
  '202611302000_create_ai_settings': createAiSettings,
  '202611302001_create_tool_configs': createToolConfigs,
  '202611302002_create_usage_counters': createUsageCounters,
  '202611302003_ai_settings_priority_rubric': addAiSettingsPriorityRubric,
  '202612010900_create_webhook_endpoints': createWebhookEndpoints,
  '202612011200_ai_settings_provider_consents': addAiSettingsProviderConsents,
  '202612011300_ai_settings_link_domains': addAiSettingsLinkDomains,
};
