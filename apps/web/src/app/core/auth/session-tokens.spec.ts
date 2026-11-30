import { TestBed } from '@angular/core/testing';
import { type RefreshAttempt, SessionTokens } from './session-tokens';

describe('SessionTokens', () => {
  let tokens: SessionTokens;
  let calls: number;
  let resolveNext: ((r: RefreshAttempt) => void) | null;

  beforeEach(() => {
    tokens = TestBed.inject(SessionTokens);
    calls = 0;
    resolveNext = null;
    tokens.register(
      () =>
        new Promise<RefreshAttempt>((resolve) => {
          calls++;
          resolveNext = resolve;
        }),
      () => undefined,
      () => undefined,
    );
  });

  it('reset during a reconnect stops the loop and ignores a refresh that lands later (N1)', async () => {
    const first = tokens.refresh();
    resolveNext?.({ kind: 'transient', error: null, retryAfterMs: 0 });
    await first;
    expect(tokens.connection()).toBe('reconnecting');

    // A retry is in flight when the user signs out.
    tokens.retryNow();
    expect(calls).toBe(2);
    const waiter = tokens.untilSettled();
    tokens.reset();
    expect(await waiter).toBeNull();
    expect(tokens.connection()).toBe('ok');
    expect(tokens.nextRetryAt()).toBeNull();

    // The server comes back and the old request succeeds: the token must not be accepted.
    resolveNext?.({ kind: 'token', token: 'revived' });
    await new Promise((r) => setTimeout(r, 10));
    expect(tokens.token).toBeNull();
    expect(tokens.connection()).toBe('ok');
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(2);
  });
});
