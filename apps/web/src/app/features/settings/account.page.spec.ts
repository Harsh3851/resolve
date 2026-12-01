import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { fakeAuth } from '../../testing/fake-auth';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { AccountPageComponent } from './account.page';

describe('AccountPageComponent: delete my account', () => {
  let http: HttpTestingController;
  let auth: ReturnType<typeof fakeAuth> & { workspaces: () => unknown[] };
  let fixture: ComponentFixture<AccountPageComponent>;
  let deleted: jasmine.Spy;

  beforeEach(async () => {
    const base = fakeAuth('owner');
    deleted = jasmine.createSpy('accountDeleted').and.resolveTo();
    auth = {
      ...base,
      accountDeleted: deleted,
      workspaces: () => [{ id: 'w1', name: 'Acme Help', slug: 'acme', role: 'owner' }],
    };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideNoopAnimations(),
        { provide: AuthService, useValue: auth },
        { provide: ConfirmService, useValue: { ask: () => Promise.resolve(true) } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(AccountPageComponent);
    fixture.detectChanges();
    http.expectOne('/api/v1/auth/sessions').flush({ sessions: [] });
    await fixture.whenStable();
  });

  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;

  function fill(email: string, password: string): void {
    const inputs = el().querySelectorAll<HTMLInputElement>(
      '[data-testid="delete-account-form"] input',
    );
    const [emailInput, passwordInput] = Array.from(inputs);
    if (!emailInput || !passwordInput) throw new Error('delete form inputs missing');
    emailInput.value = email;
    emailInput.dispatchEvent(new Event('input'));
    passwordInput.value = password;
    passwordInput.dispatchEvent(new Event('input'));
  }

  async function submit(): Promise<void> {
    el()
      .querySelector<HTMLFormElement>('[data-testid="delete-account-form"]')
      ?.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const expectDelete = () =>
    http.expectOne((r) => r.method === 'DELETE' && r.url === '/api/v1/auth/me');

  it('lists the consequences', () => {
    const text = el().querySelector('[data-testid="delete-account"]')?.textContent ?? '';
    expect(text).toContain('purged after 30 days');
    expect(text).toContain('transfer ownership');
  });

  it('refuses an email that is not the account address without calling the API', async () => {
    fill('someone@else.com', 'pw');
    await submit();
    http.expectNone('/api/v1/auth/me');
    expect(el().textContent).toContain('Type your email address exactly as shown.');
  });

  it('sends the typed email and password, then signs out to the landing page', async () => {
    fill('Owner@Example.com ', 'Correct-horse-1');
    await submit();
    const req = expectDelete();
    expect(req.request.body).toEqual({
      confirmEmail: 'Owner@Example.com',
      password: 'Correct-horse-1',
    });
    req.flush(null, { status: 204, statusText: 'No Content' });
    await fixture.whenStable();
    expect(deleted).toHaveBeenCalled();
  });

  it('marks a wrong password on the field (403)', async () => {
    fill('owner@example.com', 'wrong');
    await submit();
    expectDelete().flush(
      { error: { code: 'FORBIDDEN', message: 'x', reason: 'INVALID_CREDENTIALS', requestId: 'r' } },
      { status: 403, statusText: 'Forbidden' },
    );
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el().textContent).toContain('The password is not correct.');
    expect(deleted).not.toHaveBeenCalled();
  });

  it('explains LAST_OWNER and offers the owned workspaces (409)', async () => {
    fill('owner@example.com', 'Correct-horse-1');
    await submit();
    expectDelete().flush(
      { error: { code: 'CONFLICT', message: 'x', reason: 'LAST_OWNER', requestId: 'r' } },
      { status: 409, statusText: 'Conflict' },
    );
    await fixture.whenStable();
    fixture.detectChanges();
    const callout = el().querySelector('[data-testid="delete-last-owner"]');
    expect(callout?.textContent).toContain('transfer ownership');
    expect(callout?.textContent).toContain('Manage Acme Help');
    expect(deleted).not.toHaveBeenCalled();
  });
});
