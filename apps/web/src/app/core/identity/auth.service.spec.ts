import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { authInterceptor } from '../auth/auth.interceptor';
import { SessionTokens } from '../auth/session-tokens';
import { AuthService } from './auth.service';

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

  it('logs in, keeps the token in memory only, and signs out', async () => {
    const login = auth.login({ email: USER.email, password: 'x' });
    backend.expectOne('/api/v1/auth/login').flush(session('t2'));
    await flushMe(null);
    await login;
    expect(auth.activeWorkspace()?.name).toBe('Alpha');
    expect(localStorage.getItem('rs.token')).toBeNull();
    expect(sessionStorage.length).toBe(0);

    const out = auth.logout();
    backend.expectOne('/api/v1/auth/logout').flush(null, { status: 204, statusText: 'No Content' });
    await out;
    expect(auth.status()).toBe('anonymous');
    expect(tokens.token).toBeNull();
  });
});
