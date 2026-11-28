import { HttpErrorResponse } from '@angular/common/http';
import { apiErrorSchema, type ErrorCode, type ValidationIssue } from '@resolve/shared';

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
  readonly message: string;
  readonly requestId: string | null;
  readonly details: readonly ValidationIssue[];
}

/** Messages shown to people. The API's own message is used only for validation and conflicts. */
const CODE_MESSAGES: Record<ErrorCode, string> = {
  BAD_REQUEST: 'That request could not be processed. Check the details and try again.',
  VALIDATION_FAILED: 'Some fields need attention.',
  MALFORMED_JSON: 'That request could not be processed. Check the details and try again.',
  UNAUTHENTICATED: 'Your session has ended. Sign in again to continue.',
  FORBIDDEN: 'You do not have permission to do that in this workspace.',
  NOT_FOUND: 'We could not find what you were looking for. It may have been moved or deleted.',
  CONFLICT: 'Someone else changed this at the same time. Refresh and try again.',
  PAYLOAD_TOO_LARGE: 'That upload is too large.',
  UNSUPPORTED_MEDIA_TYPE: 'That file or content type is not supported.',
  RATE_LIMITED: 'Too many requests in a short time. Wait a moment and try again.',
  QUOTA_EXCEEDED: 'This workspace has reached its plan limit for that action.',
  AI_UNAVAILABLE: 'AI assistance is temporarily unavailable. You can keep working without it.',
  SERVICE_UNAVAILABLE: 'Resolve is temporarily unavailable. Try again in a moment.',
  INTERNAL: 'Something went wrong on our side. Try again, and quote the request ID if it persists.',
};

const KIND_MESSAGES: Record<AppErrorKind, string> = {
  offline: 'You are offline. Check your connection; Resolve reconnects automatically.',
  unreachable: 'Resolve cannot reach its server right now. Try again in a moment.',
  client: 'That request could not be completed.',
  server: CODE_MESSAGES.INTERNAL,
  'invalid-response': 'Resolve received an unexpected response. Try again.',
};

export function userMessageFor(code: ErrorCode | null, kind: AppErrorKind): string {
  return code ? CODE_MESSAGES[code] : KIND_MESSAGES[kind];
}

function headerRequestId(err: HttpErrorResponse): string | null {
  return err.headers.get('x-request-id');
}

/** Normalises anything thrown by HttpClient (or a schema failure) into an AppError. */
export function toAppError(err: unknown, isOnline = true): AppError {
  if (err instanceof AppErrorException) return err.error;

  if (!(err instanceof HttpErrorResponse)) {
    return build('invalid-response', null, null, null, []);
  }

  if (err.status === 0) {
    return build(isOnline ? 'unreachable' : 'offline', null, null, headerRequestId(err), []);
  }

  const parsed = apiErrorSchema.safeParse(err.error);
  const kind: AppErrorKind = err.status >= 500 ? 'server' : 'client';
  if (!parsed.success) {
    // A proxy answering for a dead upstream is "unreachable", not a server bug.
    const proxyFailure = err.status === 502 || err.status === 504;
    return build(proxyFailure ? 'unreachable' : kind, err.status, null, headerRequestId(err), []);
  }
  const { code, requestId, details } = parsed.data.error;
  return build(kind, err.status, code, requestId ?? headerRequestId(err), details ?? []);
}

function build(
  kind: AppErrorKind,
  status: number | null,
  code: ErrorCode | null,
  requestId: string | null,
  details: readonly ValidationIssue[],
): AppError {
  return { kind, status, code, message: userMessageFor(code, kind), requestId, details };
}

/** Thrown into observable error channels so callers receive a typed AppError. */
export class AppErrorException extends Error {
  constructor(readonly error: AppError) {
    super(error.message);
    this.name = 'AppErrorException';
  }
}
