import type { ErrorCode, ErrorReason, ValidationIssue } from '@resolve/shared';

/**
 * An error whose code, status and message are safe to send to the client. Anything thrown
 * that is not an AppError is reported as a generic 500 and only logged server-side.
 */
export class AppError extends Error {
  readonly reason?: ErrorReason;

  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: readonly ValidationIssue[],
    options?: ErrorOptions & { reason?: ErrorReason },
  ) {
    super(message, options);
    this.name = 'AppError';
    if (options?.reason) this.reason = options.reason;
  }

  /** Client-safe error with a finer `reason` (see ERROR_REASONS in @resolve/shared). */
  static withReason(
    status: number,
    code: ErrorCode,
    reason: ErrorReason,
    message: string,
  ): AppError {
    return new AppError(status, code, message, undefined, { reason });
  }

  static unauthenticated(message = 'Authentication required', reason?: ErrorReason): AppError {
    return new AppError(401, 'UNAUTHENTICATED', message, undefined, reason ? { reason } : {});
  }

  static forbidden(
    message = 'You do not have permission to do that',
    reason?: ErrorReason,
  ): AppError {
    return new AppError(403, 'FORBIDDEN', message, undefined, reason ? { reason } : {});
  }

  static notFound(message = 'Resource not found'): AppError {
    return new AppError(404, 'NOT_FOUND', message);
  }
}
