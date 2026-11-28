import { expect, test } from '@playwright/test';
import { freshPreferences } from './support/app.js';

test.describe('connection and error states', () => {
  test.beforeEach(async ({ page }) => {
    await freshPreferences(page);
  });

  test('offline shows a banner and recovers when back online', async ({ page, context }) => {
    await page.goto('/inbox');
    await expect(page.getByTestId('api-status')).toContainText('API online');
    await context.setOffline(true);
    await expect(page.getByTestId('offline-banner')).toContainText('You are offline');
    await context.setOffline(false);
    await expect(page.getByTestId('offline-banner')).toBeHidden();
    await expect(page.getByTestId('api-status')).toContainText('API online');
  });

  test('a 5xx error envelope renders a user-safe message with the request id', async ({ page }) => {
    await page.route('**/health', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'draining: pool exhausted',
            requestId: 'req-e2e-503',
          },
        }),
      }),
    );
    await page.goto('/inbox');
    const banner = page.getByTestId('api-banner');
    await expect(banner).toContainText('Resolve is temporarily unavailable');
    await expect(banner).toContainText('req-e2e-503');
    await expect(banner).not.toContainText('pool exhausted');

    await page.unroute('**/health');
    await banner.getByRole('button', { name: 'Retry' }).click();
    await expect(banner).toBeHidden();
    await expect(page.getByTestId('api-status')).toContainText('API online');
  });

  test('an unreachable API (proxy 502) is reported as unreachable', async ({ page }) => {
    await page.route('**/health', (route) => route.fulfill({ status: 502, body: 'Bad Gateway' }));
    await page.goto('/inbox');
    await expect(page.getByTestId('api-banner')).toContainText('cannot reach its server');
    await expect(page.getByTestId('api-status')).toContainText('API unreachable');
  });

  test('reduced motion collapses every duration token', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/inbox');
    const durations = await page.evaluate(() => {
      const s = getComputedStyle(document.documentElement);
      return ['--rs-duration-fast', '--rs-duration-base', '--rs-duration-slow'].map((t) =>
        s.getPropertyValue(t).trim(),
      );
    });
    expect(durations).toEqual(['0ms', '0ms', '0ms']);
  });
});

test.describe('auth shells', () => {
  test('validate inputs and never fake success', async ({ page }) => {
    const apiCalls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/')) apiCalls.push(r.url());
    });
    await page.goto('/login');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Enter work email')).toBeVisible();
    await expect(page.getByLabel('Work email')).toBeFocused();
    await expect(page.getByLabel('Work email')).toHaveAttribute('aria-invalid', 'true');

    await page.getByLabel('Work email').fill('agent@example.com');
    await page.getByRole('textbox', { name: 'Password', exact: true }).fill('a-long-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByTestId('not-connected')).toContainText('not connected yet');
    await expect(page).toHaveURL(/\/login$/);

    await page.goto('/signup');
    await page.getByRole('textbox', { name: 'Password', exact: true }).fill('short');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByText('Use at least 10 characters')).toBeVisible();

    await page.goto('/forgot-password');
    await page.getByLabel('Work email').fill('not-an-email');
    await page.getByRole('button', { name: 'Send reset link' }).click();
    await expect(page.getByText('name@company.com')).toBeVisible();
    expect(apiCalls).toEqual([]);
  });
});
