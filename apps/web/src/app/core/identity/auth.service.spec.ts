import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { authInterceptor } from '../auth/auth.interceptor';
import { SessionTokens } from '../auth/session-tokens';
import { AuthService, classifyRefreshError } from './auth.service';
import { type AppError } from '../api/app-error';

const USER = {
  id: '01JDZ8Q6V3C2M4X7Y9B0N1P2R3',
  email: 'avery@example.com',
  displayName: 'Avery',
  emailVerified: true,
  createdAt: '2026-11-29T10:00:00.000Z',
};
const WS_A = {
  id: '01JDZ8Q6V3C2M4X7Y9B0N1P2RA',
  name: 'Alpha',
  slug: 'alpha',
  role: 'owner' as const,
};
const WS_B = {
  id: '01JDZ8Q6V3C2M4X7Y9B0N1P2RB',
  name: 'Beta',
  slug: 'beta',
  role: 'viewer' as const,
};
const session = (token: string) => ({
  accessToken: token,
  tokenType: 'Bearer',
  expiresIn: 900,
  user: USER,
});

describe('AuthService', () => {
  let backend: HttpTestingController;
  let auth: AuthService;
  let tokens: SessionTokens;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    backend = TestBed.inject(HttpTestingController);
    auth = TestBed.inject(AuthService);
    tokens = TestBed.inject(SessionTokens);
    spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
  });

  afterEach(() => {
    backend.verify();
  });

  const flushMe = async (lastWorkspaceId: string | null = WS_B.id) => {
    await new Promise((r) => setTimeout(r));
    backend
      .expectOne('/api/v1/auth/me')
      .flush({ user: USER, workspaces: [WS_A, WS_B], lastWorkspaceId });
  };

  it('is anonymous without a CSRF cookie and makes no request', async () => {
    spyOn(tokens, 'hasSessionCookie').and.returnValue(false);
    await auth.ensureRestored();
    expect(auth.status()).toBe('anonymous');
  });

  it('restores a session through refresh, then loads the user and last workspace', async () => {
    spyOn(tokens, 'hasSessionCookie').and.returnValue(true);
    const restored = auth.ensureRestored();
    await new Promise((r) => setTimeout(r));
    backend.expectOne('/api/v1/auth/refresh').flush(session('t1'));
    await flushMe();
    await restored;
    expect(auth.status()).toBe('authenticated');
    expect(tokens.token).toBe('t1');
    expect(auth.activeWorkspace()?.name).toBe('Beta');
    expect(auth.role()).toBe('viewer');
    expect(auth.can('members.invite')).toBeFalse();
    expect(auth.can('tickets.read')).toBeTrue();
  });

  it('ends anonymous when the refresh is rejected', async () => {
    spyOn(tokens, 'hasSessionCookie').and.returnValue(true);
    const restored = auth.ensureRestored();
    await new Promise((r) => setTimeout(r));
    backend
      .expectOne('/api/v1/auth/refresh')
      .flush(
        { error: { code: 'UNAUTHENTICATED', message: 'x', reason: 'SESSION_REVOKED' } },
        { status: 401, statusText: 'Unauthorized' },
      );
    await restored;
    expect(auth.status()).toBe('anonymous');
    expect(tokens.token).toBeNull();
  });

  it('waits through a transient refresh failure instead of signing out (cold start 503)', async () => {
    spyOn(tokens, 'hasSessionCookie').and.returnValue(true);
    const restored = auth.ensureRestored();
    await new Promise((r) => setTimeout(r));
    backend
      .expectOne('/api/v1/auth/refresh')
      .flush(
        { error: { code: 'SERVICE_UNAVAILABLE', message: 'x' } },
        { status: 503, statusText: 'Service Unavailable', headers: { 'Retry-After': '0' } },
      );
    await new Promise((r) => setTimeout(r, 10));
    expect(auth.status()).toBe('unknown');
    expect(tokens.connection()).toBe('reconnecting');
    tokens.retryNow();
    await new Promise((r) => setTimeout(r));
    backend.expectOne('/api/v1/auth/refresh').flush(session('t3'));
    await flushMe();
    await restored;
    expect(auth.status()).toBe('authenticated');
    expect(tokens.connection()).toBe('ok');
  });

  it('never restores while a server sign-out is still pending', async () => {
    localStorage.setItem('rs.logoutPending', '1');
    spyOn(tokens, 'hasSessionCookie').and.returnValue(true);
    const restored = auth.ensureRestored();
    await new Promise((r) => setTimeout(r));
    backend.expectOne('/api/v1/auth/logout').flush(null, { status: 204, statusText: 'No Content' });
    await restored;
    expect(auth.status()).toBe('anonymous');
    expect(localStorage.getItem('rs.logoutPending')).toBeNull();
  });

  it('keeps a pending flag when sign-out cannot reach the server', async () => {
    const login = auth.login({ email: USER.email, password: 'x' });
    backend.expectOne('/api/v1/auth/login').flush(session('t4'));
    await flushMe(null);
    await login;
    const out = auth.logout();
    backend.expectOne('/api/v1/auth/logout').error(new ProgressEvent('error'));
    await out;
    expect(auth.status()).toBe('anonymous');
    expect(localStorage.getItem('rs.logoutPending')).toBe('1');
    localStorage.removeItem('rs.logoutPending');
  });

  it('logs in, keeps the token in memory only, and signs out', async () => {
    const login = auth.login({ email: USER.email, password: 'x' });
    backend.expectOne('/api/v1/auth/login').flush(session('t2'));
    await flushMe(null);
    await login;
    expect(auth.activeWorkspace()?.name).toBe('Alpha');
    const stored = [localStorage, sessionStorage]
      .flatMap((store) => Object.keys(store).map((k) => store.getItem(k) ?? ''))
      .join(' ');
    expect(stored).not.toContain('t2');

    const out = auth.logout();
    backend.expectOne('/api/v1/auth/logout').flush(null, { status: 204, statusText: 'No Content' });
    await out;
    expect(auth.status()).toBe('anonymous');
    expect(tokens.token).toBeNull();
  });

  it('signing out during an outage never revives the session; the pending logout is retried online (N1)', async () => {
    const login = auth.login({ email: USER.email, password: 'x' });
    backend.expectOne('/api/v1/auth/login').flush(session('t5'));
    await flushMe(null);
    await login;
    spyOn(tokens, 'hasSessionCookie').and.returnValue(true);

    // Outage: the refresh fails transiently and a reconnect loop starts.
    const attempt = tokens.refresh();
    await new Promise((r) => setTimeout(r));
    backend.expectOne('/api/v1/auth/refresh').error(new ProgressEvent('error'));
    await attempt;
    expect(tokens.connection()).toBe('reconnecting');

    // Sign out while the server is still unreachable.
    const out = auth.logout();
    backend.expectOne('/api/v1/auth/logout').error(new ProgressEvent('error'));
    await out;
    expect(auth.status()).toBe('anonymous');
    expect(tokens.connection()).toBe('ok');
    expect(localStorage.getItem('rs.logoutPending')).toBe('1');

    // Back online: the pending server sign-out is sent, not a refresh.
    window.dispatchEvent(new Event('online'));
    await new Promise((r) => setTimeout(r));
    backend.expectNone('/api/v1/auth/refresh');
    backend.expectOne('/api/v1/auth/logout').flush(null, { status: 204, statusText: 'No Content' });
    await new Promise((r) => setTimeout(r));
    expect(localStorage.getItem('rs.logoutPending')).toBeNull();
    expect(tokens.token).toBeNull();
  });
});

describe('classifyRefreshError', () => {
  const err = (
    status: number,
    code: AppError['code'],
    reason: AppError['reason'] = null,
  ): AppError => ({
    kind: status >= 500 ? 'server' : 'client',
    status,
    code,
    reason,
    message: '',
    requestId: null,
    details: [],
    retryAfterSeconds: null,
  });

  it('ends the session only on API envelopes that say so', () => {
    expect(classifyRefreshError(err(401, 'UNAUTHENTICATED', 'SESSION_REVOKED')).kind).toBe('ended');
    expect(classifyRefreshError(err(401, 'UNAUTHENTICATED')).kind).toBe('ended');
    expect(classifyRefreshError(err(403, 'FORBIDDEN', 'CSRF_FAILED')).kind).toBe('ended');
    expect(classifyRefreshError(err(403, 'FORBIDDEN', 'ORIGIN_NOT_ALLOWED')).kind).toBe('ended');
  });

  it('retries proxy or firewall pages and reason-less 400/403', () => {
    expect(classifyRefreshError(err(403, null)).kind).toBe('transient');
    expect(classifyRefreshError(err(400, null)).kind).toBe('transient');
    expect(classifyRefreshError(err(401, null)).kind).toBe('transient');
    expect(classifyRefreshError(err(403, 'FORBIDDEN')).kind).toBe('transient');
    expect(classifyRefreshError(err(400, 'BAD_REQUEST')).kind).toBe('transient');
    expect(classifyRefreshError(err(503, 'SERVICE_UNAVAILABLE')).kind).toBe('transient');
  });
});
