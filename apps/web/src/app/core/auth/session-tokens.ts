import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';

/** Readable double-submit cookie set by the API next to the httpOnly refresh cookie (ADR-0006). */
export const CSRF_COOKIE = '__Host-rs_csrf';
export const CSRF_HEADER = 'X-CSRF-Token';

/**
 * Result of one refresh attempt, classified by AuthService:
 * - `token`: a new access token;
 * - `ended`: the server said the session is over (revoked, reused, expired, CSRF/Origin);
 * - `transient`: the server could not answer (network, 5xx, 429). The session may be fine.
 */
export type RefreshAttempt =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'ended' }
  | { readonly kind: 'transient'; readonly error: unknown; readonly retryAfterMs: number | null };

export type ConnectionState = 'ok' | 'reconnecting';

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/**
 * Holds the access token in memory only (never in storage, so XSS cannot lift a long-lived
 * credential from disk) and runs a single-flight refresh: concurrent 401s share one
 * POST /auth/refresh.
 *
 * Only a refresh the server answers with "session ended" signs the user out. Network errors,
 * 5xx and 429 keep the session and start a background reconnect loop with exponential backoff
 * (honouring Retry-After), exposed as `connection` for a non-destructive "reconnecting" state.
 * Deliberately free of zod and HTTP code so it can live in the initial bundle; AuthService
 * (lazy) registers how to refresh and what to do when the session ends.
 */
@Injectable({ providedIn: 'root' })
export class SessionTokens {
  private readonly doc = inject(DOCUMENT);
  private accessToken: string | null = null;
  private attempt: (() => Promise<RefreshAttempt>) | null = null;
  private lost: (() => void) | null = null;
  private forbidden: (() => void) | null = null;
  private inflight: Promise<RefreshAttempt> | null = null;
  /** Bumped by `reset()`: results of attempts started before it are ignored. */
  private generation = 0;

  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private waiters: ((token: string | null) => void)[] = [];

  private readonly _connection = signal<ConnectionState>('ok');
  /** `reconnecting` while refreshes fail transiently; the session is kept. */
  readonly connection = this._connection.asReadonly();
  /** Epoch ms of the next automatic reconnect attempt (null when not reconnecting). */
  readonly nextRetryAt = signal<number | null>(null);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.clearRetry();
    });
  }

  get token(): string | null {
    return this.accessToken;
  }

  set(token: string | null): void {
    this.accessToken = token;
  }

  /** Wired by AuthService once it loads. */
  register(
    attempt: () => Promise<RefreshAttempt>,
    onLost: () => void,
    onForbidden: () => void,
  ): void {
    this.attempt = attempt;
    this.lost = onLost;
    this.forbidden = onForbidden;
  }

  /** The CSRF cookie exists only while a refresh family is alive in this browser. */
  hasSessionCookie(): boolean {
    return this.csrfToken() !== null;
  }

  csrfToken(): string | null {
    const match = new RegExp(`(?:^|;\\s*)${CSRF_COOKIE}=([^;]*)`).exec(this.doc.cookie);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }

  /** Resolves when no refresh is running (requests wait instead of sending a stale token). */
  async settled(): Promise<void> {
    if (this.inflight) await this.inflight.catch(() => null);
  }

  /** A 403 may mean the role changed elsewhere: AuthService reloads the role hints. */
  notifyForbidden(): void {
    this.forbidden?.();
  }

  /** One refresh at a time (shared by concurrent callers). */
  refresh(): Promise<RefreshAttempt> {
    if (this.inflight) return this.inflight;
    const run = this.attempt;
    if (!run) return Promise.resolve({ kind: 'ended' } as const);
    const generation = this.generation;
    const flight = run()
      .catch((error: unknown): RefreshAttempt => ({ kind: 'transient', error, retryAfterMs: null }))
      .then((result): RefreshAttempt => {
        // Signed out meanwhile: drop the result, never revive the token or the retry loop.
        if (generation !== this.generation) return { kind: 'ended' };
        this.apply(result);
        return result;
      })
      .finally(() => {
        if (this.inflight === flight) this.inflight = null;
      });
    this.inflight = flight;
    return flight;
  }

  /**
   * Resolves with a token once the session is usable again, or null if it ended. Resolves at
   * once when no reconnect is pending. Used by the reload path, which waits on a reconnect
   * screen instead of signing out.
   */
  untilSettled(): Promise<string | null> {
    if (this._connection() === 'ok') return Promise.resolve(this.accessToken);
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /**
   * For other restore steps that fail transiently (loading /auth/me): show the same
   * reconnecting state without touching the token. Pair with `reportRecovered()`.
   */
  reportTransient(delayMs: number): void {
    this._connection.set('reconnecting');
    this.nextRetryAt.set(Date.now() + delayMs);
  }

  reportRecovered(): void {
    if (this.retryTimer === null && this.inflight === null) {
      this._connection.set('ok');
      this.nextRetryAt.set(null);
    }
  }

  /**
   * Sign-out: stop the reconnect loop at once, forget the token, release anyone waiting on a
   * reconnect with null, and make any refresh still in flight a no-op when it lands.
   */
  reset(): void {
    this.generation++;
    this.accessToken = null;
    this.inflight = null;
    this.failures = 0;
    this.clearRetry();
    this._connection.set('ok');
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve(null);
  }

  /** "Retry now" from the reconnecting UI. */
  retryNow(): void {
    if (this._connection() !== 'reconnecting') return;
    this.clearRetry();
    void this.refresh();
  }

  private apply(result: RefreshAttempt): void {
    if (result.kind === 'token') {
      this.accessToken = result.token;
      this.settle(result.token);
      return;
    }
    if (result.kind === 'ended') {
      this.accessToken = null;
      this.settle(null);
      this.lost?.();
      return;
    }
    // Transient: keep the token and session, retry in the background.
    this.failures++;
    this._connection.set('reconnecting');
    const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 1));
    const jittered = Math.round(backoff * (0.75 + Math.random() * 0.5));
    const delay = Math.max(result.retryAfterMs ?? 0, jittered);
    this.clearRetry();
    this.nextRetryAt.set(Date.now() + delay);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.refresh();
    }, delay);
  }

  private settle(token: string | null): void {
    this.failures = 0;
    this.clearRetry();
    this._connection.set('ok');
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve(token);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.nextRetryAt.set(null);
  }
}
