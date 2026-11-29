import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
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
import { SessionTokens } from '../auth/session-tokens';
import { AuthApi } from './auth-api';
import { WorkspaceApi } from './workspace-api';

export type SessionStatus = 'unknown' | 'authenticated' | 'anonymous';
/** Why the user is on the sign-in page; shown as a notice there. */
export type SignedOutReason = 'expired' | 'signed-out' | 'signed-out-everywhere';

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

  constructor() {
    this.tokens.register(
      () => this.refreshAccessToken(),
      () => {
        this.sessionLost('expired');
      },
    );
    const onMessage = (e: MessageEvent<unknown>): void => {
      if (e.data === 'signed-out' && this._status() === 'authenticated') {
        this.clear();
        void this.router.navigate(['/auth/login'], { queryParams: { reason: 'signed-out' } });
      }
    };
    this.channel?.addEventListener('message', onMessage);
    inject(DestroyRef).onDestroy(() => {
      this.channel?.close();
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
    await this.startSession(session);
  }

  /** Signs in with a session issued elsewhere (invite acceptance for a new user). */
  async startSession(session: SessionResponse): Promise<void> {
    this.applyToken(session);
    this._user.set(session.user);
    await this.loadMe();
    this._status.set('authenticated');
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
    this._activeId.set(workspaceId);
  }

  async logout(returnUrl?: string): Promise<void> {
    try {
      await firstValueFrom(this.api.logout());
    } catch {
      // The cookie may already be gone; signing out locally is what matters.
    }
    this.signedOut('signed-out', returnUrl);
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
    const returnUrl = this.router.url;
    void this.router.navigate(['/auth/login'], {
      queryParams: { reason, ...(returnUrl.startsWith('/auth') ? {} : { returnUrl }) },
    });
  }

  private signedOut(reason: SignedOutReason, returnUrl?: string): void {
    this.clear();
    this.channel?.postMessage('signed-out');
    void this.router.navigate(['/auth/login'], {
      queryParams: { reason, ...(returnUrl ? { returnUrl } : {}) },
    });
  }

  private async restore(): Promise<void> {
    // No CSRF cookie means no refresh family in this browser: skip the network round trip.
    if (!this.tokens.hasSessionCookie()) {
      this._status.set('anonymous');
      return;
    }
    const token = await this.tokens.refresh();
    if (!token) {
      this._status.set('anonymous');
      return;
    }
    try {
      await this.loadMe();
      this._status.set('authenticated');
    } catch {
      this.clear();
    }
  }

  private async refreshAccessToken(): Promise<string | null> {
    try {
      const session = await firstValueFrom(this.api.refresh());
      this.applyToken(session);
      this._user.set(session.user);
      return session.accessToken;
    } catch {
      return null;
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
    this.clearTimer();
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
