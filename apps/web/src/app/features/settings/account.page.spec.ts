import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { fakeAuth } from '../../testing/fake-auth';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { AccountPageComponent } from './account.page';

const ME = '01JDEMXQ7Z8K9N4R2T6V0W1Y3S';
const OTHER = '01JDEMXQ7Z8K9N4R2T6V0W1Y3T';

function member(userId: string, role: string) {
  return {
    userId,
    email: `${userId}@example.com`,
    displayName: 'Someone',
    role,
    emailVerified: true,
    joinedAt: '2026-12-01T10:00:00.000Z',
  };
}

describe('AccountPageComponent: delete my account', () => {
  let http: HttpTestingController;
  let auth: Omit<ReturnType<typeof fakeAuth>, 'user'> & {
    user: () => unknown;
    workspaces: () => unknown[];
  };
  let fixture: ComponentFixture<AccountPageComponent>;
  let deleted: jasmine.Spy;

  beforeEach(async () => {
    const base = fakeAuth('owner');
    deleted = jasmine.createSpy('accountDeleted').and.resolveTo();
    auth = {
      ...base,
      accountDeleted: deleted,
      user: () => ({ ...base.user(), id: ME }),
      workspaces: () => [
        { id: 'w1', name: 'Acme Help', slug: 'acme', role: 'owner' },
        { id: 'w2', name: 'Solo Desk', slug: 'solo', role: 'owner' },
        { id: 'w3', name: 'Co-owned', slug: 'co', role: 'owner' },
      ],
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

  it('shows the server reason for LAST_OWNER and only the shared workspaces it blocks (409)', async () => {
    fill('owner@example.com', 'Correct-horse-1');
    await submit();
    expectDelete().flush(
      {
        error: {
          code: 'CONFLICT',
          message: 'You are the only owner of "Acme Help": transfer ownership or delete it first',
          reason: 'LAST_OWNER',
          requestId: 'r',
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await fixture.whenStable();
    http
      .expectOne('/api/v1/workspaces/w1/members')
      .flush({ members: [member(ME, 'owner'), member(OTHER, 'agent')] });
    http.expectOne('/api/v1/workspaces/w2/members').flush({ members: [member(ME, 'owner')] });
    http
      .expectOne('/api/v1/workspaces/w3/members')
      .flush({ members: [member(ME, 'owner'), member(OTHER, 'owner')] });
    await fixture.whenStable();
    fixture.detectChanges();
    const callout = el().querySelector('[data-testid="delete-last-owner"]');
    expect(callout?.textContent).toContain(
      'You are the only owner of "Acme Help", which still has other members.',
    );
    expect(callout?.textContent).toContain('Manage Acme Help');
    expect(callout?.textContent).not.toContain('Solo Desk');
    expect(callout?.textContent).not.toContain('Co-owned');
    expect(deleted).not.toHaveBeenCalled();
  });
});
