import * as z from 'zod';

/** Stable, machine-readable error codes. Clients branch on `code`, never on `message`. */
export const ERROR_CODES = [
  'BAD_REQUEST',
  'VALIDATION_FAILED',
  'MALFORMED_JSON',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'AI_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
  'INTERNAL',
] as const;

export const errorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/**
 * Optional finer-grained reason that refines `code` for flows where the client must react
 * differently (auth, tenancy, membership rules). Closed enum; additive to the envelope, so
 * clients that only branch on `code` keep working.
 */
export const ERROR_REASONS = [
  /** Login or re-authentication failed. Identical for unknown email, wrong password, disabled account. */
  'INVALID_CREDENTIALS',
  /** Email verification, password reset or invite token is unknown, expired, used or revoked. */
  'TOKEN_INVALID',
  /** Refresh/logout: missing or mismatching X-CSRF-Token. */
  'CSRF_FAILED',
  /** Refresh/logout: missing or unlisted Origin header. */
  'ORIGIN_NOT_ALLOWED',
  /** The session (refresh family) was revoked, reused or expired; sign in again. */
  'SESSION_REVOKED',
  /** The action needs a verified email address. */
  'EMAIL_NOT_VERIFIED',
  /** The workspace must keep at least one owner. */
  'LAST_OWNER',
  /** The actor may not grant, change or remove this role (includes self-changes). */
  'ROLE_NOT_ALLOWED',
  /** The workspace slug is already used. */
  'SLUG_TAKEN',
  /** The invited email already belongs to a member. */
  'ALREADY_MEMBER',
  /** The invite was issued to a different email address than the signed-in user's. */
  'INVITE_EMAIL_MISMATCH',
  /** An account already exists for the invited email; sign in and accept instead. */
  'ACCOUNT_EXISTS',
  /** The typed confirmation (workspace slug) does not match. */
  'CONFIRMATION_MISMATCH',
  /** The API key lacks the scope required by the route. */
  'SCOPE_MISSING',
  /** The email could not be delivered; nothing was changed or the change was rolled back. */
  'EMAIL_DELIVERY_FAILED',
  /** The user already owns the maximum number of workspaces (10). */
  'WORKSPACE_LIMIT_REACHED',
  /** KB: the document changed since the version the edit was based on; reload and retry. */
  'VERSION_CONFLICT',
  /** KB: the workspace reached its chunk budget (ADR-0011); ingestion is blocked. */
  'KB_LIMIT_REACHED',
  /** KB: the file type is not accepted (markdown, text, HTML, PDF). */
  'UNSUPPORTED_FILE_TYPE',
  /** KB: the file content does not match its name or declared type (magic bytes, encoding). */
  'FILE_CONTENT_MISMATCH',
  /** KB: the file could not be read (corrupt, encrypted or no extractable text). */
  'FILE_UNREADABLE',
  /** KB: the collection still contains documents. */
  'COLLECTION_NOT_EMPTY',
  /** Channels: the plus-address key is already used by another channel. */
  'ADDRESS_KEY_TAKEN',
  /** Tickets: the ticket was merged into another one and is read-only. */
  'TICKET_MERGED',
  /** Tickets: the merge is not allowed (self, already merged, or a closed target). */
  'MERGE_NOT_ALLOWED',
  /** Tickets: only a reply whose delivery failed can be retried. */
  'DELIVERY_NOT_FAILED',
  /** AI: AI is turned off for the workspace (an owner or admin enables it with consent). */
  'AI_DISABLED',
  /** AI: enabling AI needs the current consent version. */
  'AI_CONSENT_REQUIRED',
  'AI_PROVIDER_NOT_PERMITTED',
  /** AI: the deployment does not allow tenant AI (operator switch AI_TENANT_ENABLE_ALLOWED, 403). */
  'AI_DISABLED_BY_OPERATOR',
  /** Storage: the workspace has used its storage allowance (tier limit, release security RS-H2). */
  'STORAGE_QUOTA_EXCEEDED',
  /**
   * Storage: the account charged for this workspace has used its aggregate allowance across all
   * the workspaces it owns (413, code QUOTA_EXCEEDED like the per-workspace limit).
   */
  'STORAGE_OWNER_QUOTA_EXCEEDED',
  /** Storage: the platform is near its storage limit; writes are restricted for now (503). */
  'STORAGE_PLATFORM_FULL',
  /** AI: the draft was already approved, sent or discarded. */
  'DRAFT_NOT_PENDING',
  /** AI: the action was already decided. */
  'ACTION_NOT_PENDING',
  /** AI: the ticket's sender is unverified; repeat with an explicit confirmation. */
  'UNVERIFIED_SENDER_CONFIRMATION_REQUIRED',
  /** AI: the draft has no confident answer; write the reply text yourself. */
  'NO_CONFIDENT_ANSWER',
  /** AI: the tool is not configured or not enabled for the workspace. */
  'TOOL_NOT_CONFIGURED',
  /** AI: the draft has held-back sentences; edit it or acknowledge every issue. */
  'DRAFT_NEEDS_REVIEW',
  /** AI: the conversation changed since the draft was written (newer customer or agent message). */
  'DRAFT_STALE',
  'DRAFT_CONTRADICTS_SOURCE',
  /** Widget: the widget is turned off, or the key is unknown or was rotated. */
  'WIDGET_DISABLED',
  /** Widget: the identity signature does not match the email (or no secret is set). */
  'IDENTITY_INVALID',
  /** Widget: the workspace requires a verified identity to start a session. */
  'IDENTITY_REQUIRED',
  /** Widget: `required` identity mode needs an identity-verification secret first. */
  'IDENTITY_SECRET_MISSING',
  /** Widget: the conversation is closed (merged); start a new session. */
  'CONVERSATION_CLOSED',
  /** AI answers: feedback is only for the latest AI answer while the AI holds the chat. */
  'FEEDBACK_NOT_ALLOWED',
  /** AI answers: the action needs a different chat state (e.g. follow-up email after handover). */
  'AI_CHAT_STATE',
  /** AI answers: the AI assistant is not answering this conversation (take-over). */
  'AI_CHAT_NOT_ACTIVE',
  /** AI answers cannot be turned on: see `blockedBy` in the error details. */
  'AI_ANSWERS_UNAVAILABLE',
  /** AI answers: the current confirmation text version must be sent when turning them on. */
  'AI_ANSWERS_CONFIRMATION_REQUIRED',
  /** Demo: the action is not available in a demo workspace (invites, API keys, external calls). */
  'DEMO_RESTRICTED',
  /**
   * Demo start refused (429), by the limit that was hit; `Retry-After` is the end of that limit's
   * window. HOUR and DAY: demos started from the caller's address range or network in the
   * current clock hour / UTC day. PLATFORM_DAY: the platform-wide number of demos for the UTC day.
   * OPEN: the caller's range or network already holds its share of the running demos.
   */
  'DEMO_LIMIT_HOUR',
  'DEMO_LIMIT_DAY',
  'DEMO_LIMIT_PLATFORM_DAY',
  'DEMO_LIMIT_OPEN',
  /** Widget: a visitor identity signature without `expires` (every signature must expire). */
  'IDENTITY_EXPIRY_REQUIRED',
  /** Attachments (ADR-0022): not a PNG, JPEG, WebP or PDF by its bytes. */
  'ATTACHMENT_TYPE_NOT_ALLOWED',
  /** Attachments: over the per-file size limit (2 MB). */
  'ATTACHMENT_TOO_LARGE',
  /** Attachments: over the per-message file count. */
  'ATTACHMENT_TOO_MANY',
  /** Attachments: content storage is not available on this deployment. */
  'ATTACHMENTS_DISABLED',
  /**
   * Attachments: the workspace's attachment allowance (a share of its storage, kept apart from
   * messages and tickets) is used up, or storage is tight; send the message as text.
   */
  'ATTACHMENT_STORAGE_FULL',
  /** Tickets: another permanent delete of this ticket is in progress. */
  'PURGE_IN_PROGRESS',
  /** Uploads: the body stalled or did not arrive in time (408). */
  'UPLOAD_TIMEOUT',
] as const;

export const errorReasonSchema = z.enum(ERROR_REASONS);
export type ErrorReason = z.infer<typeof errorReasonSchema>;

export const validationIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
});
export type ValidationIssue = z.infer<typeof validationIssueSchema>;

/** Envelope for every non-2xx JSON response from the API. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: errorCodeSchema,
    message: z.string(),
    reason: errorReasonSchema.optional(),
    requestId: z.string().optional(),
    details: z.array(validationIssueSchema).optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
