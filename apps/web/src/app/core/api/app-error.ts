import { HttpErrorResponse } from '@angular/common/http';
import {
  apiErrorSchema,
  type ErrorCode,
  type ErrorReason,
  type ValidationIssue,
} from '@resolve/shared';

/** Where a failure came from, which decides the state the UI shows. */
export type AppErrorKind =
  | 'offline' // the browser has no network
  | 'unreachable' // network up, API not answering (proxy 502/504, DNS, CORS)
  | 'client' // 4xx with an error envelope
  | 'server' // 5xx
  | 'invalid-response'; // 2xx whose body failed schema validation

/** A user-safe description of a failed API call. Never contains stack traces or raw bodies. */
export interface AppError {
  readonly kind: AppErrorKind;
  readonly status: number | null;
  readonly code: ErrorCode | null;
  /** Finer cause for auth/tenancy/membership rules; null when the server sent none. */
  readonly reason: ErrorReason | null;
  readonly message: string;
  readonly requestId: string | null;
  readonly details: readonly ValidationIssue[];
  /** From `Retry-After` on 429/503, in seconds. */
  readonly retryAfterSeconds: number | null;
}

/** Messages shown to people. The API's own message is never shown verbatim. */
const CODE_MESSAGES: Record<ErrorCode, string> = {
  BAD_REQUEST: 'That request could not be processed. Check the details and try again.',
  VALIDATION_FAILED: 'Some fields need attention.',
  MALFORMED_JSON: 'That request could not be processed. Check the details and try again.',
  UNAUTHENTICATED: 'Your session has ended. Sign in again to continue.',
  FORBIDDEN: 'You do not have permission to do that in this workspace.',
  NOT_FOUND: 'We could not find what you were looking for. It may have been moved or deleted.',
  CONFLICT: 'Someone else changed this at the same time. Refresh and try again.',
  PAYLOAD_TOO_LARGE: 'That is too large to save. Try a smaller file or a shorter text.',
  UNSUPPORTED_MEDIA_TYPE: 'That file or content type is not supported.',
  RATE_LIMITED: 'Too many attempts in a short time. Wait a moment and try again.',
  QUOTA_EXCEEDED: 'This workspace has reached its plan limit for that action.',
  AI_UNAVAILABLE: 'AI assistance is temporarily unavailable. You can keep working without it.',
  SERVICE_UNAVAILABLE: 'Resolve is temporarily unavailable. Try again in a moment.',
  INTERNAL: 'Something went wrong on our side. Try again, and quote the request ID if it persists.',
};

/**
 * Precise messages per reason; they win over the generic code message. Partial on purpose:
 * reasons added by later phases fall back to the code message until the UI maps them.
 */
export const REASON_MESSAGES: Partial<Record<ErrorReason, string>> = {
  INVALID_CREDENTIALS: 'That email and password do not match. Check both and try again.',
  TOKEN_INVALID: 'This link has expired or has already been used. Request a new one to continue.',
  CSRF_FAILED: 'We could not confirm this request came from Resolve. Sign in again to continue.',
  ORIGIN_NOT_ALLOWED: 'This request came from an unexpected site. Sign in again from Resolve.',
  SESSION_REVOKED: 'Your session ended or was signed out elsewhere. Sign in again to continue.',
  EMAIL_NOT_VERIFIED:
    'Confirm your email address first. Check your inbox or send a new confirmation link.',
  LAST_OWNER:
    'A workspace needs at least one owner. Make someone else an owner first, or delete the workspace.',
  ROLE_NOT_ALLOWED: 'Your role cannot grant, change or remove that role.',
  SLUG_TAKEN: 'That workspace URL is already taken. Try a different one.',
  ALREADY_MEMBER: 'That person is already a member of this workspace.',
  INVITE_EMAIL_MISMATCH:
    'This invitation was sent to a different email address. Sign in with that address to accept it.',
  ACCOUNT_EXISTS:
    'An account already exists for this email. Sign in with it to accept the invitation.',
  CONFIRMATION_MISMATCH: 'The workspace URL you typed does not match. Type it exactly as shown.',
  SCOPE_MISSING: 'This API key does not have the permission needed for that action.',
  EMAIL_DELIVERY_FAILED:
    'We could not send the email, so nothing was changed. Try again in a moment.',
  DRAFT_NEEDS_REVIEW:
    'Some sentences of this reply still need review. Fix them or tick each one, then send again.',
  DRAFT_STALE:
    'The conversation changed since this draft was written. Review the new messages or regenerate it.',
  DRAFT_CONTRADICTS_SOURCE:
    'A sentence in this reply contradicts the article it cites. Remove or rewrite it, then send again.',
  DRAFT_NOT_PENDING:
    'This draft is no longer waiting: it was replaced by a newer one, or already sent or discarded.',
  ACTION_NOT_PENDING: 'This action was already approved or rejected.',
  UNVERIFIED_SENDER_CONFIRMATION_REQUIRED:
    'The sender of this ticket is unverified. Confirm that you checked it, then try again.',
  NO_CONFIDENT_ANSWER: 'The AI had no confident answer here. Write the reply yourself.',
  AI_PROVIDER_NOT_PERMITTED:
    'This provider is not available on this server (Gemini needs a paid project in production).',
  DEMO_RESTRICTED: 'This is not available in the demo. Create your own workspace to use it.',
  STORAGE_QUOTA_EXCEEDED:
    'This workspace has used all of its storage, so nothing was saved. Delete old documents or tickets, or ask an owner to check Settings > Workspace.',
  STORAGE_OWNER_QUOTA_EXCEEDED:
    'The workspace owner’s account has used its storage allowance across all of their workspaces, so nothing was saved. The owner can free space in any of those workspaces.',
  STORAGE_PLATFORM_FULL:
    'Resolve is short of storage right now, so new content cannot be saved for the moment. Try again later.',
  AI_DISABLED_BY_OPERATOR: 'AI features are not available on this deployment.',
  AI_CHAT_NOT_ACTIVE: 'The AI assistant no longer has this chat: it is already with the team.',
  AI_ANSWERS_UNAVAILABLE:
    'AI answers cannot be turned on right now. The banner in Settings > Chat widget says why.',
  AI_ANSWERS_CONFIRMATION_REQUIRED:
    'The AI answers confirmation changed. Read it again and confirm to turn AI answers on.',
};

const KIND_MESSAGES: Record<AppErrorKind, string> = {
  offline: 'You are offline. Check your connection; Resolve reconnects automatically.',
  unreachable: 'Resolve cannot reach its server right now. Try again in a moment.',
  client: 'That request could not be completed.',
  server: CODE_MESSAGES.INTERNAL,
  'invalid-response': 'Resolve received an unexpected response. Try again.',
};

export function userMessageFor(
  code: ErrorCode | null,
  kind: AppErrorKind,
  reason: ErrorReason | null = null,
  retryAfterSeconds: number | null = null,
): string {
  const precise = reason ? REASON_MESSAGES[reason] : undefined;
  if (precise) return precise;
  if (code === 'RATE_LIMITED' && retryAfterSeconds !== null) {
    const minutes = Math.ceil(retryAfterSeconds / 60);
    return minutes > 1
      ? `Too many attempts. Try again in about ${minutes} minutes.`
      : 'Too many attempts. Try again in a minute.';
  }
  if (code === 'SERVICE_UNAVAILABLE' && retryAfterSeconds !== null) {
    return retryAfterSeconds <= 60
      ? 'Resolve is busy right now. Try again in a few seconds.'
      : `Resolve is busy right now. Try again in about ${Math.ceil(retryAfterSeconds / 60)} minutes.`;
  }
  return code ? CODE_MESSAGES[code] : KIND_MESSAGES[kind];
}

function headerRequestId(err: HttpErrorResponse): string | null {
  return err.headers.get('x-request-id');
}

function retryAfter(err: HttpErrorResponse): number | null {
  const raw = err.headers.get('retry-after');
  if (!raw) return null;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return n;
  // HTTP-date form (RFC 9110).
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/** Normalises anything thrown by HttpClient (or a schema failure) into an AppError. */
export function toAppError(err: unknown, isOnline = true): AppError {
  if (err instanceof AppErrorException) return err.error;

  if (!(err instanceof HttpErrorResponse)) {
    return build('invalid-response', null, null, null, null, [], null);
  }

  if (err.status === 0) {
    return build(
      isOnline ? 'unreachable' : 'offline',
      null,
      null,
      null,
      headerRequestId(err),
      [],
      null,
    );
  }

  const parsed = apiErrorSchema.safeParse(err.error);
  const kind: AppErrorKind = err.status >= 500 ? 'server' : 'client';
  if (!parsed.success) {
    // A proxy answering for a dead upstream is "unreachable", not a server bug.
    const proxyFailure = err.status === 502 || err.status === 504;
    return build(
      proxyFailure ? 'unreachable' : kind,
      err.status,
      null,
      null,
      headerRequestId(err),
      [],
      retryAfter(err),
    );
  }
  const { code, reason, requestId, details } = parsed.data.error;
  return build(
    kind,
    err.status,
    code,
    reason ?? null,
    requestId ?? headerRequestId(err),
    details ?? [],
    retryAfter(err),
  );
}

function build(
  kind: AppErrorKind,
  status: number | null,
  code: ErrorCode | null,
  reason: ErrorReason | null,
  requestId: string | null,
  details: readonly ValidationIssue[],
  retryAfterSeconds: number | null,
): AppError {
  return {
    kind,
    status,
    code,
    reason,
    message: userMessageFor(code, kind, reason, retryAfterSeconds),
    requestId,
    details,
    retryAfterSeconds,
  };
}

/**
 * Validation issues per request-body field (`body.email` -> `email`), first message wins.
 * Server messages are short rule descriptions ("must be at least 10 characters").
 */
export function fieldErrors(error: AppError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of error.details) {
    const field = d.path.replace(/^body\./, '').split('.')[0] ?? '';
    if (field && !(field in out)) out[field] = d.message;
  }
  return out;
}

/** Thrown into observable error channels so callers receive a typed AppError. */
export class AppErrorException extends Error {
  constructor(readonly error: AppError) {
    super(error.message);
    this.name = 'AppErrorException';
  }
}
