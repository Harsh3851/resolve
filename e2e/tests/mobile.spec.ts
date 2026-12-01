import { anonymousTest, expect, test } from './support/fixtures.js';
import {
  AUTH_ROUTES,
  SHELL_ROUTES,
  expectNoHorizontalScroll,
  freshPreferences,
} from './support/app.js';

test.describe('mobile layout', () => {
  test.beforeEach(async ({ page }) => {
    await freshPreferences(page);
  });

  for (const width of [375, 360]) {
    test(`no horizontal scroll at ${width}px on any app page`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 800 });
      for (const path of [...SHELL_ROUTES, '/not-a-page']) {
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await expectNoHorizontalScroll(page);
      }
    });

    anonymousTest(`no horizontal scroll at ${width}px on the public pages`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 800 });
      for (const path of AUTH_ROUTES) {
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await expectNoHorizontalScroll(page);
      }
    });
  }

  test('drawer navigation at 375px: opens, traps focus, closes with Esc and on navigation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/inbox');
    const sidebar = page.getByTestId('sidebar');
    const toggle = page.getByTestId('sidebar-toggle');

    await expect(sidebar).toHaveAttribute('inert', '');
    await expect(toggle).toHaveAccessibleName('Open navigation');

    await toggle.click();
    await expect(sidebar).toHaveAttribute('aria-modal', 'true');
    await expect(sidebar).not.toHaveAttribute('inert', '');
    await expect(sidebar.getByRole('link', { name: 'Knowledge' })).toBeInViewport();
    await expect
      .poll(() => page.evaluate(() => !!document.activeElement?.closest('#rs-sidebar')))
      .toBe(true);

    // Tab never leaves the drawer.
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement?.closest('#rs-sidebar'))).toBe(
        true,
      );
    }

    await page.keyboard.press('Escape');
    await expect(sidebar).toHaveAttribute('inert', '');
    await expect(toggle).toBeFocused();

    await toggle.click();
    await sidebar.getByRole('link', { name: 'Analytics' }).click();
    await expect(page).toHaveURL(/\/analytics$/);
    await expect(sidebar).toHaveAttribute('inert', '');
    await expect(page.getByRole('heading', { level: 1, name: 'Analytics' })).toBeVisible();
  });
});
