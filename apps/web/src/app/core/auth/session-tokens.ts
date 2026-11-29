import { DOCUMENT } from '@angular/common';
import { Injectable, inject } from '@angular/core';

/** Readable double-submit cookie set by the API next to the httpOnly refresh cookie (ADR-0006). */
export const CSRF_COOKIE = '__Host-rs_csrf';
export const CSRF_HEADER = 'X-CSRF-Token';

/**
 * Holds the access token in memory only (never in storage, so XSS cannot lift a long-lived
 * credential from disk) and runs a single-flight refresh: concurrent 401s or callers share one
 * POST /auth/refresh. Deliberately free of zod and HTTP code so it can live in the initial
 * bundle for the interceptor; AuthService (lazy) registers how to refresh and what to do when
 * the session is lost.
 */
@Injectable({ providedIn: 'root' })
export class SessionTokens {
  private readonly doc = inject(DOCUMENT);
  private accessToken: string | null = null;
  private refresher: (() => Promise<string | null>) | null = null;
  private lost: (() => void) | null = null;
  private inflight: Promise<string | null> | null = null;

  get token(): string | null {
    return this.accessToken;
  }

  set(token: string | null): void {
    this.accessToken = token;
  }

  /** Wired by AuthService once it loads. */
  register(refresher: () => Promise<string | null>, onLost: () => void): void {
    this.refresher = refresher;
    this.lost = onLost;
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

  /** One refresh at a time; resolves with the new token, or null when the session is gone. */
  refresh(): Promise<string | null> {
    if (this.inflight) return this.inflight;
    const run = this.refresher;
    if (!run) return Promise.resolve(null);
    this.inflight = run()
      .then((token) => {
        this.accessToken = token;
        if (token === null) this.lost?.();
        return token;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }
}
