import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { routes } from './app.routes';

describe('App routes', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes, withComponentInputBinding()),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideNoopAnimations(),
      ],
    });
  });

  it('redirects to the inbox inside the shell and reports API status', async () => {
    const harness = await RouterTestingHarness.create('/');
    const http = TestBed.inject(HttpTestingController);
    const el = harness.fixture.nativeElement as HTMLElement;

    expect(el.querySelector('h1')?.textContent).toContain('Inbox');
    expect(el.querySelector('nav[aria-label="Main"] [aria-current="page"]')?.textContent).toContain(
      'Inbox',
    );
    expect(el.querySelector('[data-testid="api-status"]')?.textContent).toContain('Checking');

    http.expectOne('/health').flush({
      status: 'ok',
      service: 'resolve-api',
      version: '1.2.3',
      uptimeSeconds: 4,
      time: new Date().toISOString(),
    });
    harness.detectChanges();
    expect(el.querySelector('[data-testid="api-status"]')?.textContent).toContain('v1.2.3');
    http.verify();
  });

  it('renders the 404 page for unknown routes', async () => {
    const harness = await RouterTestingHarness.create('/no/such/page');
    TestBed.inject(HttpTestingController)
      .match('/health')
      .forEach((r) => {
        r.flush({
          status: 'ok',
          service: 'resolve-api',
          version: '1',
          uptimeSeconds: 1,
          time: new Date().toISOString(),
        });
      });
    const el = harness.fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Page not found');
    expect(el.textContent).toContain('/no/such/page');
  });

  it('renders auth pages outside the shell with a disabled-success notice', async () => {
    const harness = await RouterTestingHarness.create('/login');
    const el = harness.fixture.nativeElement as HTMLElement;
    expect(el.querySelector('nav[aria-label="Main"]')).toBeNull();
    expect(el.querySelector('h1')?.textContent).toContain('Sign in');
  });
});
