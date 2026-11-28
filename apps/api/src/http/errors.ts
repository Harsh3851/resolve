import type { ErrorCode, ValidationIssue } from '@resolve/shared';

/**
 * An error whose code, status and message are safe to send to the client. Anything thrown
 * that is not an AppError is reported as a generic 500 and only logged server-side.
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: readonly ValidationIssue[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AppError';
  }

  static notFound(message = 'Resource not found'): AppError {
    return new AppError(404, 'NOT_FOUND', message);
  }
}
