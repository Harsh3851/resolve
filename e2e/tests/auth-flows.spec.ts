import { type Page } from '@playwright/test';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { resetVerificationMailBudget } from './support/test-database.js';
import {
  PASSWORD,
  createAccount,
  mailToken,
  randomIp,
  signIn,
  uniqueEmail,
} from './support/identity.js';

// Phase 2 web: sign-up, verification, sign-in, session restore, reset and the failure paths,
// against the real API (MySQL + Mongo) with mail read from the e2e outbox.

const passwordBox = (page: Page, name = 'Password') =>
  page.getByRole('textbox', { name, exact: true });

test('sign up, confirm the email, sign in, survive a reload, sign out', async ({ page }) => {
  // This test is about the real emailed link: start with a fresh platform verification budget.
  await resetVerificationMailBudget();
  const email = uniqueEmail('signup');
  const since = Date.now() - 1000;

  await test.step('sign up shows a neutral check-your-email state', async () => {
    await page.goto('/auth/signup');
    await page.getByLabel('Your name').fill('Sam Signup');
    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Workspace name').fill('Signup Support');
    await passwordBox(page).fill(PASSWORD);
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByTestId('check-email')).toContainText(email);
  });

  const token = await mailToken(email, 'verify_email', since);

  await test.step('the email link confirms the address once and leaves no token in the URL', async () => {
    await page.goto(`/auth/verify-email#token=${token}`);
    await expect(page.getByTestId('verify-done')).toBeVisible();
    expect(page.url()).not.toContain('token=');
    // A fresh document, like opening the email link again in a new tab.
    await page.goto('about:blank');
    await page.goto(`/auth/verify-email#token=${token}`);
    await expect(page.getByTestId('verify-failed')).toContainText('no longer works');
  });

  await test.step('wrong password gets the uniform message, the right one signs in', async () => {
    await page.goto('/auth/login');
    await page.getByLabel('Work email').fill(email);
    await passwordBox(page).fill('not-the-password-1');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByTestId('form-error')).toContainText('email and password do not match');
    await passwordBox(page).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByTestId('workspace-switcher')).toContainText('Signup Support');
    await expect(page.getByTestId('verify-banner')).toBeHidden();
  });

  await test.step('a reload restores the session from the refresh cookie; no token in storage', async () => {
    await page.reload();
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    const stored = await page.evaluate(() =>
      [localStorage, sessionStorage]
        .flatMap((store) => Object.keys(store).map((k) => store.getItem(k) ?? ''))
        .join(' '),
    );
    expect(stored).not.toContain('eyJ');
    const cookies = await page.context().cookies();
    expect(cookies.find((c) => c.name === '__Secure-rs_rt')?.httpOnly).toBe(true);
  });

  await test.step('sign out returns to sign-in and protects the app', async () => {
    await page.getByTestId('user-menu').click();
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await expect(page).toHaveURL(/\/auth\/login\?reason=signed-out/);
    await expect(page.getByTestId('login-notice')).toContainText('signed out');
    await page.goto('/settings/members');
    await expect(page).toHaveURL(/\/auth\/login\?returnUrl=%2Fsettings%2Fmembers/);
  });
});

test('unconfirmed accounts see the banner, can resend, and cannot invite', async ({ page }) => {
  // This test is about the real emailed link: start with a fresh platform verification budget.
  await resetVerificationMailBudget();
  const account = await createAccount({ verified: false, displayName: 'Una Unverified' });
  await signIn(page, account);
  await page.goto('/inbox');
  const banner = page.getByTestId('verify-banner');
  await expect(banner).toContainText(account.email);
  await banner.getByRole('button', { name: 'Resend link' }).click();
  await expect(banner).toContainText('on its way');
  await page.goto('/settings/invites');
  await expect(page.getByTestId('no-access')).toContainText('Confirm your email first');
  // API keys and a second workspace also need a confirmed address (403 EMAIL_NOT_VERIFIED).
  await page.goto('/settings/api-keys');
  await expect(page.getByTestId('keys-unverified')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create key' })).toBeDisabled();
  await page.goto('/workspaces/new');
  await expect(page.getByTestId('create-unverified')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create workspace' })).toBeDisabled();
});

test('password reset works once and replaces the old password', async ({ page }) => {
  const account = await createAccount({ displayName: 'Rita Reset' });
  const since = Date.now() - 1000;
  await page.goto('/auth/forgot-password');
  await page.getByLabel('Work email').fill(account.email);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByTestId('reset-sent')).toContainText(account.email);

  const token = await mailToken(account.email, 'reset_password', since);
  const fresh = 'Another-strong-pass-77';
  await page.goto(`/auth/reset-password#token=${token}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Choose a new password' }),
  ).toBeVisible();
  expect(page.url()).not.toContain('token=');
  await passwordBox(page, 'New password').fill(fresh);
  await passwordBox(page, 'Confirm new password').fill('mismatch-value-123');
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(page.getByText('The passwords do not match.')).toBeVisible();
  await passwordBox(page, 'Confirm new password').fill(fresh);
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(page).toHaveURL(/reason=password-reset/);
  await expect(page.getByTestId('login-notice')).toContainText('Password updated');

  await page.getByLabel('Work email').fill(account.email);
  await passwordBox(page).fill(account.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId('form-error')).toContainText('do not match');
  await passwordBox(page).fill(fresh);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/inbox$/);

  // The same link cannot be used twice.
  await page.goto('about:blank');
  await page.goto(`/auth/reset-password#token=${token}`);
  await passwordBox(page, 'New password').fill('Third-strong-pass-88');
  await passwordBox(page, 'Confirm new password').fill('Third-strong-pass-88');
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(page.getByTestId('form-error')).toContainText('expired or has already been used');
});

test('refresh without the CSRF header is refused; a tampered cookie ends the session', async ({
  page,
  baseURL,
}) => {
  const account = await createAccount({ displayName: 'Cass Csrf' });
  await signIn(page, account);
  const origin = new URL(baseURL ?? 'http://127.0.0.1:4210').origin;

  const missing = await page.request.post('/api/v1/auth/refresh', { headers: { Origin: origin } });
  expect([401, 403]).toContain(missing.status());
  expect(((await missing.json()) as { error: { reason?: string } }).error.reason).toBe(
    'CSRF_FAILED',
  );

  const badOrigin = await page.request.post('/api/v1/auth/refresh', {
    headers: { Origin: 'https://evil.example' },
  });
  expect(((await badOrigin.json()) as { error: { reason?: string } }).error.reason).toBe(
    'ORIGIN_NOT_ALLOWED',
  );

  // The session still works from the app...
  await page.goto('/inbox');
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();

  // ...until the double-submit cookie no longer matches.
  const csrf = (await page.context().cookies()).find((c) => c.name === '__Host-rs_csrf');
  expect(csrf).toBeDefined();
  if (csrf) await page.context().addCookies([{ ...csrf, value: 'tampered-value' }]);
  await page.goto('/settings/account');
  await expect(page).toHaveURL(/\/auth\/login/);
});

test('a network failure shows a precise message and the form recovers', async ({ page }) => {
  const account = await createAccount({ displayName: 'Nell Network' });
  await page.goto('/auth/login');
  await page.route('**/api/v1/auth/login', (route) => route.abort('internetdisconnected'));
  await page.getByLabel('Work email').fill(account.email);
  await passwordBox(page).fill(account.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId('form-error')).toContainText('cannot reach its server');
  await page.unroute('**/api/v1/auth/login');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/inbox$/);
});

test('revoking a device signs it out; sign out everywhere ends every session', async ({
  page,
  browser,
}) => {
  const account = await createAccount({ displayName: 'Dee Devices' });
  const other = await browser.newContext({ extraHTTPHeaders: { 'X-Forwarded-For': randomIp() } });
  const second = await other.newPage();
  try {
    await signIn(page, account);
    await signIn(second, account);
    await second.goto('/inbox');
    await expect(second.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();

    await page.goto('/settings/account');
    const rows = page.getByTestId('session-row');
    await expect(rows).toHaveCount(2);
    await rows
      .filter({ hasNotText: 'This device' })
      .getByRole('button', { name: /Sign out/ })
      .click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out device' }).click();
    await expect(rows).toHaveCount(1);

    await second.goto('/settings/account');
    await expect(second).toHaveURL(/\/auth\/login/);

    await page.getByRole('button', { name: 'Sign out everywhere' }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Sign out everywhere' })
      .click();
    await expect(page).toHaveURL(/reason=signed-out-everywhere/);
    await page.goto('/inbox');
    await expect(page).toHaveURL(/\/auth\/login/);
  } finally {
    await other.close();
  }
});
