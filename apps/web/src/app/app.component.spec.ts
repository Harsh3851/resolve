import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { routes } from './app.routes';

describe('App shell', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideRouter(routes), provideHttpClient(), provideHttpClientTesting()],
    });
  });

  it('renders the placeholder home with the API status', async () => {
    const harness = await RouterTestingHarness.create('/');
    const http = TestBed.inject(HttpTestingController);
    const el = harness.routeNativeElement;
    if (!el) throw new Error('route did not render');
    expect(el.querySelector('h1')?.textContent).toContain('Resolve');
    expect(el.querySelector('[data-testid="api-status"]')?.textContent).toContain('checking');

    http.expectOne('/health').flush({
      status: 'ok',
      service: 'resolve-api',
      version: '1.2.3',
      uptimeSeconds: 4,
      time: new Date().toISOString(),
    });
    harness.detectChanges();
    expect(el.querySelector('[data-testid="api-status"]')?.textContent).toContain(
      'online (v1.2.3)',
    );
    http.verify();
  });
});
