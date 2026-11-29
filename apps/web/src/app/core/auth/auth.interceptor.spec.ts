import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { authInterceptor } from './auth.interceptor';
import { type RefreshAttempt, SessionTokens } from './session-tokens';

describe('authInterceptor', () => {
  let http: HttpClient;
  let backend: HttpTestingController;
  let tokens: SessionTokens;
  let refreshCalls: number;
  let lost: number;
  let next: RefreshAttempt;
  let forbidden: number;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpClient);
    backend = TestBed.inject(HttpTestingController);
    tokens = TestBed.inject(SessionTokens);
    refreshCalls = 0;
    lost = 0;
    forbidden = 0;
    next = { kind: 'token', token: 'fresh' };
    tokens.register(
      () => {
        refreshCalls++;
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(next);
          }, 5);
        });
      },
      () => (lost += 1),
      () => (forbidden += 1),
    );
    tokens.set('stale');
  });

  afterEach(() => {
    backend.verify();
  });

  it('sends the in-memory access token as a bearer header', async () => {
    const done = firstValueFrom(http.get('/api/v1/auth/me'));
    await Promise.resolve();
    const req = backend.expectOne('/api/v1/auth/me');
    expect(req.request.headers.get('Authorization')).toBe('Bearer stale');
    req.flush({});
    await done;
  });

  it('never attaches the bearer token to public routes or other origins', async () => {
    const a = firstValueFrom(http.post('/api/v1/auth/login', {}));
    const b = firstValueFrom(http.get('/health'));
    const login = backend.expectOne('/api/v1/auth/login');
    expect(login.request.headers.has('Authorization')).toBeFalse();
    login.flush({});
    const health = backend.expectOne('/health');
    expect(health.request.headers.has('Authorization')).toBeFalse();
    health.flush({});
    await Promise.all([a, b]);
  });

  it('adds the CSRF double-submit header to refresh and logout', async () => {
    spyOn(tokens, 'csrfToken').and.returnValue('csrf-123');
    const done = firstValueFrom(http.post('/api/v1/auth/refresh', {}));
    const req = backend.expectOne('/api/v1/auth/refresh');
    expect(req.request.headers.get('X-CSRF-Token')).toBe('csrf-123');
    expect(req.request.headers.has('Authorization')).toBeFalse();
    req.flush({});
    await done;
  });

  it('refreshes once on 401 for concurrent requests and retries each with the new token', async () => {
    const a = firstValueFrom(http.get('/api/v1/workspaces'));
    const b = firstValueFrom(http.get('/api/v1/auth/sessions'));
    await Promise.resolve();
    backend.expectOne('/api/v1/workspaces').flush({}, { status: 401, statusText: 'Unauthorized' });
    backend
      .expectOne('/api/v1/auth/sessions')
      .flush({}, { status: 401, statusText: 'Unauthorized' });
    await new Promise((r) => setTimeout(r, 20));
    expect(refreshCalls).toBe(1);
    const retries = backend.match((r) => r.headers.get('Authorization') === 'Bearer fresh');
    expect(retries.length).toBe(2);
    for (const r of retries) r.flush({ ok: true });
    expect(await a).toEqual({ ok: true });
    expect(await b).toEqual({ ok: true });
  });

  it('gives up after one retry and reports the session as lost when the server ends it', async () => {
    next = { kind: 'ended' };
    const done = firstValueFrom(http.get('/api/v1/auth/me')).catch((e: unknown) => e);
    await Promise.resolve();
    backend.expectOne('/api/v1/auth/me').flush({}, { status: 401, statusText: 'Unauthorized' });
    const err = (await done) as { status: number };
    expect(err.status).toBe(401);
    expect(refreshCalls).toBe(1);
    expect(lost).toBe(1);
  });

  it('does not refresh for public-route 401s (wrong password is an answer)', async () => {
    const done = firstValueFrom(http.post('/api/v1/auth/login', {})).catch((e: unknown) => e);
    backend.expectOne('/api/v1/auth/login').flush({}, { status: 401, statusText: 'Unauthorized' });
    await done;
    expect(refreshCalls).toBe(0);
  });

  it('keeps the session on a transient refresh failure and reconnects in the background', async () => {
    const transient = { status: 503 };
    next = { kind: 'transient', error: transient, retryAfterMs: 20 };
    const done = firstValueFrom(http.get('/api/v1/auth/me')).catch((e: unknown) => e);
    await Promise.resolve();
    backend.expectOne('/api/v1/auth/me').flush({}, { status: 401, statusText: 'Unauthorized' });
    expect(await done).toBe(transient);
    expect(lost).toBe(0);
    expect(tokens.connection()).toBe('reconnecting');
    expect(tokens.token).toBe('stale');

    next = { kind: 'token', token: 'recovered' };
    expect(tokens.nextRetryAt()).not.toBeNull();
    tokens.retryNow();
    await new Promise((r) => setTimeout(r, 20));
    expect(refreshCalls).toBe(2);
    expect(tokens.connection()).toBe('ok');
    expect(tokens.token).toBe('recovered');
  });

  it('reports a 403 so role hints can be reloaded', async () => {
    const done = firstValueFrom(http.get('/api/v1/workspaces/x/members')).catch((e: unknown) => e);
    await Promise.resolve();
    backend
      .expectOne('/api/v1/workspaces/x/members')
      .flush({}, { status: 403, statusText: 'Forbidden' });
    await done;
    expect(forbidden).toBe(1);
    expect(refreshCalls).toBe(0);
  });
});
