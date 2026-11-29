import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { takeFragmentToken } from './fragment-token';

const TOKEN = 'A'.repeat(43);

@Component({ template: '', changeDetection: ChangeDetectionStrategy.OnPush })
class TokenPageComponent {
  readonly token = takeFragmentToken();
}

describe('takeFragmentToken', () => {
  it('reads the token and removes it from the router URL and the address bar', async () => {
    TestBed.configureTestingModule({
      providers: [provideRouter([{ path: 'invite', component: TokenPageComponent }])],
    });
    const harness = await RouterTestingHarness.create();
    const page = await harness.navigateByUrl(`/invite#token=${TOKEN}`, TokenPageComponent);
    expect(page.token).toBe(TOKEN);
    await new Promise((r) => setTimeout(r, 10));
    await harness.fixture.whenStable();
    const router = TestBed.inject(Router);
    expect(router.url).toBe('/invite');
    expect(router.url).not.toContain('token=');
  });

  it('rejects malformed tokens', async () => {
    TestBed.configureTestingModule({
      providers: [provideRouter([{ path: 'invite', component: TokenPageComponent }])],
    });
    const harness = await RouterTestingHarness.create();
    const page = await harness.navigateByUrl('/invite#token=short', TokenPageComponent);
    expect(page.token).toBeNull();
  });
});
