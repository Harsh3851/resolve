import { clearComposerDrafts } from '../storage/composer-drafts';
import { clearNotificationKeys } from '../storage/notification-keys';
import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import {
  type LoginRequest,
  type MeResponse,
  type Permission,
  type Role,
  ROLE_PERMISSIONS,
  type SessionResponse,
  type User,
  type WorkspaceSummary,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type ActivatedRouteSnapshot, Router } from '@angular/router';
import { type AppError, toAppError } from '../api/app-error';
import { type RefreshAttempt, SessionTokens } from '../auth/session-tokens';
import { PreferenceStore } from '../storage/preference-store';
import { AuthApi } from './auth-api';
import { WorkspaceApi } from './workspace-api';

export type SessionStatus = 'unknown' | 'authenticated' | 'anonymous';
/** Why the user is on the sign-in page; shown as a notice there. */
export type SignedOutReason =
  'expired' | 'signed-out' | 'signed-out-everywhere' | 'password-reset' | 'logout-pending';

/**
 * Set when sign-out could not reach the server, so the refresh cookie may still be valid. While
 * set, a reload never restores the session; it retries the server sign-out instead (shared
 * computers: "Sign out" must not be undone by the next visitor reloading).
 */
export const LOGOUT_PENDING_KEY = 'rs.logoutPending';

/** Server answers that mean the session itself is over (not that the server is unwell). */
const SESSION_ENDED_REASONS = new Set(['SESSION_REVOKED', 'CSRF_FAILED', 'ORIGIN_NOT_ALLOWED']);

/** Transient = the server could not answer properly; the session may still be valid. */
export function isTransient(error: AppError): boolean {
  return (
    error.kind === 'offline' ||
    error.kind === 'unreachable' ||
    error.kind === 'server' ||
    error.code === 'RATE_LIMITED'
  );
}

/** Refresh outcome: only 401/403 (and 400 malformed cookies) with no transient cause end it. */
export function classifyRefreshError(error: AppError): RefreshAttempt {
  const transient: RefreshAttempt = {
    kind: 'transient',
    error: null,
    retryAfterMs: error.retryAfterSeconds !== null ? error.retryAfterSeconds * 1000 : null,
  };
  if (isTransient(error)) return transient;
  // Only the API's own error envelope may end a session: a proxy or firewall error page (no
  // `code`) is retried, never treated as a sign-out.
  const envelope = error.code !== null;
  if (!envelope) return transient;
  // 401 from the refresh route: no, expired or revoked refresh family.
  if (error.status === 401) return { kind: 'ended' };
  // 400/403 end the session only with a session reason (CSRF, Origin, revoked). The API's
  // reason-less 400 ("conflicting session cookies") clears both cookies, so the retry gets a
  // 401 and ends it then.
  if (error.reason !== null && SESSION_ENDED_REASONS.has(error.reason)) return { kind: 'ended' };
  return transient;
}

function deepest(snapshot: ActivatedRouteSnapshot): ActivatedRouteSnapshot {
  let route = snapshot;
  while (route.firstChild) route = route.firstChild;
  return route;
}

const CHANNEL = 'rs-auth';
/** Refresh this long before the access token expires (it lives 15 minutes). */
const REFRESH_LEAD_MS = 60_000;

/**
 * The signed-in session: user, workspaces, active workspace and role, plus the flows that change
 * them. Restores a session on reload through the refresh cookie, refreshes the access token a
 * minute before it expires, and tells other tabs when this one signs out.
 */
@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly api = inject(AuthApi);
  private readonly workspacesApi = inject(WorkspaceApi);
  private readonly tokens = inject(SessionTokens);
  private readonly router = inject(Router);
  private readonly doc = inject(DOCUMENT);
  private readonly store = inject(PreferenceStore);

  private readonly _status = signal<SessionStatus>('unknown');
  private readonly _user = signal<User | null>(null);
  private readonly _workspaces = signal<readonly WorkspaceSummary[]>([]);
  private readonly _activeId = signal<string | null>(null);

  readonly status = this._status.asReadonly();
  readonly user = this._user.asReadonly();
  readonly workspaces = this._workspaces.asReadonly();
  readonly activeWorkspace = computed(
    () => this._workspaces().find((w) => w.id === this._activeId()) ?? null,
  );
  readonly role = computed<Role | null>(() => this.activeWorkspace()?.role ?? null);
  readonly emailVerified = computed(() => this._user()?.emailVerified ?? false);

  private restoring: Promise<void> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly channel: BroadcastChannel | null =
    typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;

  private authzTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped whenever the session is cleared, to reject refresh results that arrive later. */
  private epoch = 0;
  private logoutRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private logoutRetries = 0;

  constructor() {
    this.tokens.register(
      () => this.refreshAccessToken(),
      () => {
        this.sessionLost('expired');
      },
      () => {
        this.scheduleAuthorizationRefresh();
      },
    );
    const onMessage = (e: MessageEvent<unknown>): void => {
      if (e.data === 'signed-out' && this._status() === 'authenticated') {
        this.clear();
        void this.router.navigate(['/auth/login'], { queryParams: { reason: 'signed-out' } });
      }
    };
    this.channel?.addEventListener('message', onMessage);
    // Back online with a sign-out still pending: finish it right away.
    const onOnline = (): void => {
      if (this.store.get(LOGOUT_PENDING_KEY) === '1') void this.retryPendingLogout();
    };
    this.doc.defaultView?.addEventListener('online', onOnline);
    inject(DestroyRef).onDestroy(() => {
      this.channel?.close();
      this.doc.defaultView?.removeEventListener('online', onOnline);
      this.clearLogoutRetry();
      this.clearTimer();
    });
  }

  /** True when the active workspace role grants the permission (UI hint; the API enforces). */
  can(permission: Permission): boolean {
    const role = this.role();
    return role !== null && ROLE_PERMISSIONS[role].has(permission);
  }

  /** Resolves once the session state is known (restored from the refresh cookie, or none). */
  ensureRestored(): Promise<void> {
    if (this._status() !== 'unknown') return Promise.resolve();
    this.restoring ??= this.restore().finally(() => {
      this.restoring = null;
    });
    return this.restoring;
  }

  async login(credentials: LoginRequest): Promise<void> {
    const session = await firstValueFrom(this.api.login(credentials));
    // A new sign-in starts a new refresh family; any earlier pending sign-out is moot.
    this.store.remove(LOGOUT_PENDING_KEY);
    this.clearLogoutRetry();
    await this.startSession(session);
  }

  /** Signs in with a session issued elsewhere (invite acceptance for a new user). */
  async startSession(session: SessionResponse): Promise<void> {
    this.applyToken(session);
    this._user.set(session.user);
    await this.loadMe();
    this._status.set('authenticated');
  }

  /** Takes the user returned by a profile change (no reload needed). */
  applyUser(user: User): void {
    if (this._user()?.id === user.id) this._user.set(user);
  }

  /** Reloads the user and workspace list (after verify, accept, create, leave, delete...). */
  async loadMe(): Promise<MeResponse> {
    const me = await firstValueFrom(this.api.me());
    this._user.set(me.user);
    this._workspaces.set(me.workspaces);
    const keep = me.workspaces.some((w) => w.id === this._activeId());
    if (!keep) {
      const last = me.workspaces.find((w) => w.id === me.lastWorkspaceId);
      this._activeId.set((last ?? me.workspaces[0])?.id ?? null);
    }
    return me;
  }

  async switchWorkspace(workspaceId: string): Promise<void> {
    const result = await firstValueFrom(this.workspacesApi.switchTo(workspaceId));
    this._workspaces.update((list) =>
      list.some((w) => w.id === workspaceId)
        ? list.map((w) => (w.id === workspaceId ? { ...w, role: result.role } : w))
        : [...list, { ...result.workspace, role: result.role }],
    );
    clearComposerDrafts();
    this._activeId.set(workspaceId);
  }

  async logout(returnUrl?: string): Promise<void> {
    const ended = await this.serverLogout();
    this.signedOut(ended ? 'signed-out' : 'logout-pending', returnUrl);
  }

  /**
   * Ends the refresh family on the server. Returns false only when the server could not be
   * reached; then the pending flag makes the next load retry instead of restoring.
   */
  async serverLogout(): Promise<boolean> {
    try {
      await firstValueFrom(this.api.logout());
    } catch (err: unknown) {
      if (isTransient(toAppError(err))) {
        this.store.set(LOGOUT_PENDING_KEY, '1');
        this.scheduleLogoutRetry();
        return false;
      }
      // 401/403: the family is already gone server-side.
    }
    this.store.remove(LOGOUT_PENDING_KEY);
    this.clearLogoutRetry();
    return true;
  }

  /**
   * While a server sign-out is pending, keep retrying it (backoff, and at once when the browser
   * comes back online) until it succeeds, a new sign-in replaces the family, or the flag is gone.
   */
  private scheduleLogoutRetry(): void {
    if (this.logoutRetryTimer) return;
    const delay = Math.min(30_000, 2_000 * 2 ** this.logoutRetries);
    this.logoutRetries++;
    this.logoutRetryTimer = setTimeout(() => {
      this.logoutRetryTimer = null;
      void this.retryPendingLogout();
    }, delay);
  }

  private async retryPendingLogout(): Promise<void> {
    if (this.store.get(LOGOUT_PENDING_KEY) !== '1' || this._status() === 'authenticated') {
      this.clearLogoutRetry();
      return;
    }
    if (!this.tokens.hasSessionCookie()) {
      this.store.remove(LOGOUT_PENDING_KEY);
      this.clearLogoutRetry();
      return;
    }
    await this.serverLogout();
  }

  private clearLogoutRetry(): void {
    if (this.logoutRetryTimer) clearTimeout(this.logoutRetryTimer);
    this.logoutRetryTimer = null;
    this.logoutRetries = 0;
  }

  /** Ends the in-memory session after a change that revoked it server-side (password reset). */
  endLocalSession(reason: SignedOutReason): void {
    this.signedOut(reason);
  }

  /**
   * After DELETE /auth/me: the server already revoked every session and cleared the cookies.
   * Ends the session here and in other tabs, then shows the landing page with a confirmation.
   */
  async accountDeleted(): Promise<void> {
    this.store.remove(LOGOUT_PENDING_KEY);
    this.clearLogoutRetry();
    this.clear();
    this.channel?.postMessage('signed-out');
    await this.router.navigate(['/'], { queryParams: { account: 'deleted' } });
  }

  async logoutEverywhere(): Promise<void> {
    await firstValueFrom(this.api.logoutAll());
    try {
      await firstValueFrom(this.api.logout());
    } catch {
      // Already revoked by logout-all; the call only clears this browser's cookies.
    }
    this.signedOut('signed-out-everywhere');
  }

  /** The refresh failed: the session was revoked, expired or replayed elsewhere. */
  sessionLost(reason: SignedOutReason): void {
    if (this._status() !== 'authenticated') {
      this.clear();
      return;
    }
    this.clear();
    const returnUrl = this.currentPathWithoutFragment();
    const keep = !returnUrl.startsWith('/auth') && !returnUrl.startsWith('/invite');
    void this.router.navigate(['/auth/login'], {
      queryParams: { reason, ...(keep ? { returnUrl } : {}) },
    });
  }

  /** The URL without its fragment, so a `#token=` can never travel into `returnUrl`. */
  private currentPathWithoutFragment(): string {
    const tree = this.router.parseUrl(this.router.url);
    tree.fragment = null;
    return this.router.serializeUrl(tree);
  }

  /**
   * A 403 may mean the caller's role changed elsewhere: reload `/me` (debounced) and, if the
   * current page now needs a permission the role lacks, move to the no-access page.
   */
  private scheduleAuthorizationRefresh(): void {
    if (this._status() !== 'authenticated' || this.authzTimer) return;
    this.authzTimer = setTimeout(() => {
      this.authzTimer = null;
      void this.refreshAuthorization();
    }, 300);
  }

  async refreshAuthorization(): Promise<void> {
    try {
      await this.loadMe();
    } catch {
      return;
    }
    const route = deepest(this.router.routerState.snapshot.root);
    const needed = route.data['permission'] as Permission | undefined;
    if (needed && !this.can(needed)) {
      await this.router.navigate(['/settings/no-access'], { queryParams: { need: needed } });
    }
  }

  private signedOut(reason: SignedOutReason, returnUrl?: string): void {
    this.clear();
    this.channel?.postMessage('signed-out');
    void this.router.navigate(['/auth/login'], {
      queryParams: { reason, ...(returnUrl ? { returnUrl } : {}) },
    });
  }

  private async restore(): Promise<void> {
    // A sign-out that never reached the server: finish it now, never restore.
    if (this.store.get(LOGOUT_PENDING_KEY) === '1') {
      if (this.tokens.hasSessionCookie()) await this.serverLogout();
      else this.store.remove(LOGOUT_PENDING_KEY);
      this._status.set('anonymous');
      return;
    }
    // No CSRF cookie means no refresh family in this browser: skip the network round trip.
    if (!this.tokens.hasSessionCookie()) {
      this._status.set('anonymous');
      return;
    }
    const first = await this.tokens.refresh();
    // A transient failure keeps waiting on the reconnect screen instead of signing out.
    const token =
      first.kind === 'token'
        ? first.token
        : first.kind === 'ended'
          ? null
          : await this.tokens.untilSettled();
    if (!token) {
      this._status.set('anonymous');
      return;
    }
    for (let failures = 0; ; failures++) {
      try {
        await this.loadMe();
        this.tokens.reportRecovered();
        this._status.set('authenticated');
        return;
      } catch (err: unknown) {
        const error = toAppError(err);
        if (!isTransient(error)) {
          this.clear();
          return;
        }
        const delay = Math.min(30_000, 1_000 * 2 ** failures);
        this.tokens.reportTransient(delay);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private async refreshAccessToken(): Promise<RefreshAttempt> {
    const epoch = this.epoch;
    try {
      const session = await firstValueFrom(this.api.refresh());
      // Signed out while this refresh was in flight: never accept the result (N1). The rotated
      // family is ended by the pending server sign-out.
      if (epoch !== this.epoch) return { kind: 'ended' };
      this.applyToken(session);
      this._user.set(session.user);
      return { kind: 'token', token: session.accessToken };
    } catch (err: unknown) {
      const result = classifyRefreshError(toAppError(err));
      return result.kind === 'transient' ? { ...result, error: err } : result;
    }
  }

  private applyToken(session: SessionResponse): void {
    this.tokens.set(session.accessToken);
    this.clearTimer();
    const delay = Math.max(5_000, session.expiresIn * 1000 - REFRESH_LEAD_MS);
    this.refreshTimer = setTimeout(() => {
      // Only refresh proactively while the tab is visible; otherwise the next request does.
      if (this.doc.visibilityState === 'visible') void this.tokens.refresh();
    }, delay);
  }

  private clear(): void {
    clearComposerDrafts();
    const userId = this._user()?.id;
    if (userId) clearNotificationKeys(userId);
    this.clearTimer();
    this.epoch++;
    // Stops any reconnect loop and discards refreshes still in flight (N1): a signed-out tab
    // must never pick a session back up when the server returns.
    this.tokens.reset();
    this.tokens.set(null);
    this._user.set(null);
    this._workspaces.set([]);
    this._activeId.set(null);
    this._status.set('anonymous');
  }

  private clearTimer(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }
}
