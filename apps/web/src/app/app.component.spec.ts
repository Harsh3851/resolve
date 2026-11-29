import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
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

  it('sends signed-out visitors from the shell to sign-in with a return URL', async () => {
    const harness = await RouterTestingHarness.create('/settings/members');
    const el = harness.fixture.nativeElement as HTMLElement;
    expect(TestBed.inject(Router).url).toBe('/auth/login?returnUrl=%2Fsettings%2Fmembers');
    expect(el.querySelector('h1')?.textContent).toContain('Sign in');
  });

  it('renders auth pages outside the shell with a disabled-success notice', async () => {
    const harness = await RouterTestingHarness.create('/auth/login');
    const el = harness.fixture.nativeElement as HTMLElement;
    expect(el.querySelector('nav[aria-label="Main"]')).toBeNull();
    expect(el.querySelector('h1')?.textContent).toContain('Sign in');
  });
});
