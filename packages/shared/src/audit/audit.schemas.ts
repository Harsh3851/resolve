import * as z from 'zod';
import { isoDateTimeSchema, ulidSchema } from '../common/primitives.js';

/** Security-relevant actions recorded in the append-only audit log. */
export const AUDIT_ACTIONS = [
  'auth.signup',
  'auth.signup_existing_email',
  'auth.login',
  'auth.login_failed',
  'auth.logout',
  'auth.logout_all',
  'auth.refresh_reuse_detected',
  'auth.session_revoked',
  'auth.email_verified',
  'auth.password_reset_requested',
  'auth.password_reset',
  'auth.password_changed',
  'user.disabled',
  'workspace.created',
  'workspace.updated',
  'workspace.deleted',
  'workspace.ownership_transferred',
  'member.role_changed',
  'member.removed',
  'member.left',
  'invite.created',
  'invite.revoked',
  'invite.accepted',
  'invite.delivery_failed',
  'api_key.created',
  'api_key.revoked',
  'kb.collection_created',
  'kb.collection_updated',
  'kb.collection_deleted',
  'kb.document_created',
  'kb.document_uploaded',
  'kb.document_updated',
  'kb.document_published',
  'kb.document_unpublished',
  'kb.document_deleted',
  'kb.reindex_requested',
  'ticket.created',
  'ticket.updated',
  'ticket.assigned',
  'ticket.merged',
  'ticket.bulk_updated',
  'ticket.replied',
  'ticket.note_added',
  'ticket.delivery_retried',
  'ticket.delivery_failed',
  'ticket.sla_breached',
  'sla_policy.updated',
  'sla_policy.deleted',
  'channel.created',
  'channel.rotated',
  'channel.deleted',
  'widget.settings_updated',
  'widget.key_rotated',
  'widget.identity_secret_rotated',
  'widget.identity_secret_deleted',
  'ai.settings_updated',
  'ai.consent_recorded',
  'ai.document_verified',
  'ai.document_unverified',
  'ai.tool_updated',
  'ai.triage_overridden',
  'ai.draft_approved',
  'ai.draft_rejected',
  'ai.action_approved',
  'ai.action_rejected',
  'ai.action_executed',
  'webhook.created',
  'webhook.updated',
  'webhook.deleted',
  'webhook.rotated',
  'webhook.disabled',
  'webhook.redelivered',
  'analytics.settings_updated',
  'mail.paused',
  'mail.resumed',
] as const;
export const auditActionSchema = z.enum(AUDIT_ACTIONS);
export type AuditAction = z.infer<typeof auditActionSchema>;

export const auditLogEntrySchema = z.object({
  id: ulidSchema,
  action: auditActionSchema,
  actorType: z.enum(['user', 'api_key', 'system', 'anonymous']),
  actorId: ulidSchema.nullable(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  meta: z.record(z.string(), z.unknown()),
  ip: z.string().nullable(),
  requestId: z.string().nullable(),
  createdAt: isoDateTimeSchema,
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

export const auditLogQuerySchema = z.object({
  /** Return entries older than this entry id (ids are time-ordered ULIDs). */
  before: ulidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  action: auditActionSchema.optional(),
});
export type AuditLogQuery = z.infer<typeof auditLogQuerySchema>;

export const auditLogResponseSchema = z.object({
  entries: z.array(auditLogEntrySchema),
  /** Pass as `before` to fetch the next page; null when there are no more entries. */
  nextBefore: ulidSchema.nullable(),
});
export type AuditLogResponse = z.infer<typeof auditLogResponseSchema>;
