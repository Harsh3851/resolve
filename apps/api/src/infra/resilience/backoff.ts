/**
 * Exponential backoff with equal jitter (ADR-0009): half of the capped exponential delay is
 * fixed, the other half random, so retries spread out without ever retrying immediately.
 * Shared by the job queue and (Phase 6) webhook deliveries.
 */
export function backoffDelayMs(
  attempt: number,
  opts: { baseMs?: number; capMs?: number; random?: () => number } = {},
): number {
  const base = opts.baseMs ?? 2_000;
  const cap = opts.capMs ?? 5 * 60_000;
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  const half = exp / 2;
  return Math.round(half + (opts.random ?? Math.random)() * half);
}
