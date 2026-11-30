/**
 * Classifies an error as transient (infrastructure: a store unreachable, a write conflict, a lock
 * timeout) or permanent (the input itself cannot be processed). Callers retry transient errors a
 * bounded number of times and quarantine permanent ones instead of retrying forever.
 */
const TRANSIENT_NAMES = new Set([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
  'MongoPoolClearedError',
  'TransactionConflictError',
]);
const TRANSIENT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'PROTOCOL_CONNECTION_LOST',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_LOCK_DEADLOCK',
  'ER_CON_COUNT_ERROR',
]);
const TRANSIENT_LABELS = ['TransientTransactionError', 'RetryableWriteError', 'ResetPool'];
const TRANSIENT_MESSAGES =
  /queue limit reached|pool is closed|client must be connected|before initial connection|connection .* closed/i;

export function isTransientError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    message?: unknown;
    errorLabels?: unknown;
    hasErrorLabel?: (label: string) => boolean;
    cause?: unknown;
  };
  if (typeof e.name === 'string' && TRANSIENT_NAMES.has(e.name)) return true;
  if (typeof e.code === 'string' && TRANSIENT_CODES.has(e.code)) return true;
  if (e.status === 503) return true;
  if (typeof e.hasErrorLabel === 'function') {
    const has = e.hasErrorLabel.bind(err);
    if (TRANSIENT_LABELS.some((l) => has(l))) return true;
  } else if (
    Array.isArray(e.errorLabels) &&
    TRANSIENT_LABELS.some((l) => (e.errorLabels as unknown[]).includes(l))
  ) {
    return true;
  }
  if (typeof e.message === 'string' && TRANSIENT_MESSAGES.test(e.message)) return true;
  return e.cause !== undefined && e.cause !== err ? isTransientError(e.cause) : false;
}
