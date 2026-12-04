import type { ErrorReason } from '@resolve/shared';
import type { AppError } from '../../core/api/app-error';

/**
 * What the limit that refused a demo start (429) means to the visitor. The API names the limit in
 * `reason` and sends the end of its window as `Retry-After`: an hourly limit must not read "today".
 */
const LIMIT_MESSAGES: Partial<Record<ErrorReason, string>> = {
  DEMO_LIMIT_HOUR: 'Too many demos were started from your network this hour.',
  DEMO_LIMIT_DAY: 'Too many demos were started from your network today.',
  DEMO_LIMIT_PLATFORM_DAY: 'All of today’s live demos have been used.',
  DEMO_LIMIT_OPEN: 'Your network already has live demos open. Finish one of them first.',
};

/** "Try again in 40 seconds / 12 minutes / about 5 hours." from a Retry-After in seconds. */
export function demoRetryText(seconds: number | null): string {
  if (seconds === null) return 'Try again in a few minutes.';
  if (seconds < 90) {
    const s = Math.max(1, Math.ceil(seconds));
    return `Try again in ${String(s)} ${s === 1 ? 'second' : 'seconds'}.`;
  }
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 90) return `Try again in ${String(minutes)} minutes.`;
  return `Try again in about ${String(Math.round(minutes / 60))} hours.`;
}

/** The message shown when the demo could not start (a 404 is handled by the page itself). */
export function demoStartErrorMessage(e: AppError): string {
  const retry = demoRetryText(e.retryAfterSeconds);
  if (e.status === 429) {
    const limit = e.reason ? LIMIT_MESSAGES[e.reason] : undefined;
    // Without a named limit (the per-minute request limiter) no window is claimed.
    return `${limit ?? 'Too many demo requests came from your network.'} ${retry}`;
  }
  if (e.status === 503) return `All demo workspaces are in use right now. ${retry}`;
  return `The demo could not start. ${e.message}`;
}
