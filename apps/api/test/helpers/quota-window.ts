import { vi } from 'vitest';

const TEN_MINUTES = 10 * 60_000;

/**
 * Holds `Date.now()` at the start of the next fixed quota window until the returned function is
 * called. For tests that count requests against a limit ("N pass, the next one is refused").
 *
 * Quota counters are fixed windows of the wall clock (`windowKey` in infra/quota/quota-store.ts),
 * so a count that is spread over real requests starts again whenever a window boundary falls
 * between the first and the last of them, and the request that should be refused is served. On a
 * loaded machine the 121 file reads of one such test take about 20 s: 1 run in 30 crosses a
 * 10-minute boundary, more when the machine is slower.
 *
 * The next window, not the current one: a counter document expires at the end of its window
 * (TTL index, mongod's own clock), so a window that is still ahead of the real clock cannot be
 * removed while the test runs. Only `Date.now()` is held; timers, `new Date()` and the
 * instance's ManualClock (tokens, sessions) keep working.
 */
export function holdQuotaWindow(windowMs = TEN_MINUTES): () => void {
  const at = (Math.floor(Date.now() / windowMs) + 1) * windowMs;
  const spy = vi.spyOn(Date, 'now').mockReturnValue(at);
  return () => {
    spy.mockRestore();
  };
}
