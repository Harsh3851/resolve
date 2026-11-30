import { type Page, type Route } from '@playwright/test';
import { anonymousTest, expect, test } from './support/fixtures.js';
import { PASSWORD, createAccount, mailToken, signIn } from './support/identity.js';

// Phase 2 web review (H1, H2, M1-M5, M8): the session inside the running app, not only on a
// cold reload. A 401 on a live request makes the app refresh and retry; transient refresh
// failures must never sign anyone out.

const UNAUTHENTICATED = {
  status: 401,
  contentType: 'application/json',
  body: JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } }),
};
const BUSY = {
  status: 503,
  contentType: 'application/json',
  headers: { 'Retry-After': '1' },
  body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'busy' } }),
};

/** The next members list request answers 401 once, as if the access token had just expired. */
async function expireOnce(page: Page): Promise<void> {
  let done = false;
  await page.route('**/api/v1/workspaces/*/members', async (route: Route) => {
    if (done) {
      await route.continue();
      return;
    }
    done = true;
    await route.fulfill(UNAUTHENTICATED);
  });
}

async function openMembersInApp(page: Page): Promise<void> {
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('link', { name: 'Members' })
    .click();
}

test.describe('in-app token refresh', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/settings/account');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Account and security' }),
    ).toBeVisible();
  });

  test('an expired access token is refreshed and the request retried transparently', async ({
    page,
  }) => {
    const refreshes: number[] = [];
    page.on('response', (r) => {
      if (r.url().endsWith('/api/v1/auth/refresh')) refreshes.push(r.status());
    });
    await expireOnce(page);
    await openMembersInApp(page);
    await expect(page.getByTestId('member-row').first()).toBeVisible();
    expect(refreshes).toEqual([200]);
    await expect(page).toHaveURL(/\/settings\/members$/);
  });

  test('a refresh answering 503 keeps the session and shows reconnecting', async ({ page }) => {
    await page.route('**/api/v1/auth/refresh', (route) => route.fulfill(BUSY));
    await expireOnce(page);
    await openMembersInApp(page);
    await expect(page.getByTestId('reconnecting-banner')).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/members$/);
    await page.unroute('**/api/v1/auth/refresh');
    await page.getByTestId('reconnecting-banner').getByRole('button', { name: 'Try now' }).click();
    await expect(page.getByTestId('reconnecting-banner')).toBeHidden();
    // Still signed in: the app keeps working without a sign-in.
    await page
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('link', { name: 'Audit log' })
      .click();
    await expect(page.getByTestId('audit-row').first()).toBeVisible();
  });

  test('a refresh that cannot reach the network keeps the session too', async ({ page }) => {
    await page.route('**/api/v1/auth/refresh', (route) => route.abort('internetdisconnected'));
    await expireOnce(page);
    await openMembersInApp(page);
    await expect(page.getByTestId('reconnecting-banner')).toBeVisible();
    await expect(page).not.toHaveURL(/\/auth\/login/);
    await page.unroute('**/api/v1/auth/refresh');
    await page.getByTestId('reconnecting-banner').getByRole('button', { name: 'Try now' }).click();
    await expect(page.getByTestId('reconnecting-banner')).toBeHidden();
  });

  test('a session ended on the server signs out with an announced notice', async ({ page }) => {
    // Revoke this session family the way another device would, then let the token "expire".
    const sessions = page.getByTestId('session-row');
    await expect(sessions.first()).toBeVisible();
    await page.route('**/api/v1/auth/refresh', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'UNAUTHENTICATED', message: 'ended', reason: 'SESSION_REVOKED' },
        }),
      }),
    );
    await expireOnce(page);
    await openMembersInApp(page);
    await expect(page).toHaveURL(/\/auth\/login\?reason=expired/);
    await expect(page).toHaveURL(/returnUrl=%2Fsettings%2Fmembers/);
    await expect(page.getByTestId('login-notice')).toContainText('session ended');
    await expect(page.locator('.cdk-live-announcer-element')).toContainText('session ended');
  });
});

test('signing out during an outage never revives the session when the server returns (N1)', async ({
  page,
  context,
}) => {
  await page.goto('/settings/account');
  await expect(page.getByRole('heading', { level: 1, name: 'Account and security' })).toBeVisible();

  // Outage: refresh and logout cannot reach the server; an in-app request needs a refresh.
  await page.route('**/api/v1/auth/refresh', (route) => route.abort('internetdisconnected'));
  await page.route('**/api/v1/auth/logout', (route) => route.abort('internetdisconnected'));
  await expireOnce(page);
  await openMembersInApp(page);
  await expect(page.getByTestId('reconnecting-banner')).toBeVisible();

  await page.getByTestId('user-menu').click();
  await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/reason=logout-pending/);

  // Server back: record what the signed-out tab sends from now on.
  const refreshes: number[] = [];
  const logouts: number[] = [];
  page.on('response', (r) => {
    if (r.url().endsWith('/api/v1/auth/refresh')) refreshes.push(r.status());
    if (r.url().endsWith('/api/v1/auth/logout')) logouts.push(r.status());
  });
  await page.unroute('**/api/v1/auth/refresh');
  await page.unroute('**/api/v1/auth/logout');
  await context.setOffline(true);
  await context.setOffline(false);

  // The pending server sign-out is sent and succeeds; no refresh revives the session.
  await expect.poll(() => logouts, { timeout: 15_000 }).toContain(204);
  await page.waitForTimeout(3_000); // longer than the first reconnect backoff that used to fire
  expect(refreshes).toEqual([]);
  expect((await context.cookies()).some((c) => c.name === '__Secure-rs_rt')).toBe(false);
  await page.goto('/inbox');
  await expect(page).toHaveURL(/\/auth\/login/);
});

test('a reload while Resolve answers 503 waits on a reconnect screen, then restores', async ({
  page,
}) => {
  await page.route('**/api/v1/auth/refresh', (route) => route.fulfill(BUSY));
  await page.goto('/settings/members');
  await expect(page.getByTestId('reconnecting')).toBeVisible();
  await expect(page).not.toHaveURL(/\/auth\/login/);
  await page.unroute('**/api/v1/auth/refresh');
  await page.getByTestId('reconnecting').getByRole('button', { name: 'Try now' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Members' })).toBeVisible();
  await expect(page.getByTestId('reconnecting')).toBeHidden();
});

test('signing out in one tab signs out the other tab of the same browser', async ({ page }) => {
  await page.goto('/inbox');
  const other = await page.context().newPage();
  await other.goto('/settings/account');
  await expect(
    other.getByRole('heading', { level: 1, name: 'Account and security' }),
  ).toBeVisible();
  await page.getByTestId('user-menu').click();
  await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/auth\/login/);
  await expect(other).toHaveURL(/\/auth\/login\?reason=signed-out/);
  await other.close();
});

test('a sign-out that cannot reach the server is finished on the next load, never undone', async ({
  page,
}) => {
  await page.goto('/inbox');
  await page.route('**/api/v1/auth/logout', (route) => route.abort('internetdisconnected'));
  await page.getByTestId('user-menu').click();
  await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/reason=logout-pending/);
  await expect(page.getByTestId('login-notice')).toContainText('could not be reached');
  await page.unroute('**/api/v1/auth/logout');

  // The refresh cookie is still there, but the next load signs out on the server instead.
  const logouts: number[] = [];
  page.on('response', (r) => {
    if (r.url().endsWith('/api/v1/auth/logout')) logouts.push(r.status());
  });
  await page.goto('/inbox');
  await expect(page).toHaveURL(/\/auth\/login/);
  expect(logouts).toEqual([204]);
  await page.goto('/inbox');
  await expect(page).toHaveURL(/\/auth\/login/);
});

anonymousTest(
  'a password reset while signed in ends the session with a notice',
  async ({ page }) => {
    const account = await createAccount({ displayName: 'Pat Reset' });
    await signIn(page, account);
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    const since = Date.now() - 1000;
    const res = await page.request.post('/api/v1/auth/password/forgot', {
      data: { email: account.email },
    });
    expect(res.status()).toBe(202);
    const token = await mailToken(account.email, 'reset_password', since);
    await page.goto(`/auth/reset-password#token=${token}`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Choose a new password' }),
    ).toBeVisible();
    // The router state holds no token either (M1).
    expect(await page.evaluate(() => location.href)).not.toContain('token=');
    await page.getByRole('textbox', { name: 'New password', exact: true }).fill(`${PASSWORD}-new`);
    await page
      .getByRole('textbox', { name: 'Confirm new password', exact: true })
      .fill(`${PASSWORD}-new`);
    await page.getByRole('button', { name: 'Save new password' }).click();
    await expect(page).toHaveURL(/reason=password-reset/);
    await expect(page.getByTestId('login-notice')).toContainText('Password updated');
  },
);
