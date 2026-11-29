import { anonymousTest, expect, test } from './support/fixtures.js';
import { EXTERNAL, freshPreferences } from './support/app.js';

// Regression tests for the Phase 1 review findings (docs/reviews/phase-1.md).

anonymousTest.describe('H1 theme on cold load', () => {
  anonymousTest(
    'a stored dark theme is the first styled paint, with no deferred stylesheet',
    async ({ page }) => {
      await freshPreferences(page, { 'rs.theme': 'dark' });
      // Slow stylesheets expose any light-theme critical CSS painted before them.
      await page.route('**/*.css', async (route) => {
        await new Promise((r) => setTimeout(r, 800));
        await route.continue();
      });
      await page.goto('/auth/login');
      // Every stylesheet is render-blocking (no media="print" + onload swap).
      expect(await page.locator('link[rel="stylesheet"][media="print"]').count()).toBe(0);
      // No inlined critical CSS that could hold only the light tokens.
      expect(
        await page.evaluate(() =>
          Array.from(document.querySelectorAll('style')).some((s) =>
            (s.textContent ?? '').includes('--rs-surface-base:'),
          ),
        ),
      ).toBe(false);
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
        'rgb(16, 19, 18)',
      );
    },
  );
});

test.describe('H2 single-key shortcuts can be turned off', () => {
  test('the Settings switch disables /, [ and G sequences and persists', async ({ page }) => {
    await freshPreferences(page, { 'rs.sidebar': 'expanded' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/settings/preferences?section=shortcuts');
    const toggle = page.getByRole('switch', { name: /single-key shortcuts/i });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();

    await page.reload();
    await expect(page.getByRole('switch', { name: /single-key shortcuts/i })).not.toBeChecked();
    await page.locator('#main-content').focus();
    await page.keyboard.press('[');
    await expect(page.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await expect(page).toHaveURL(/\/settings/);
    await page.keyboard.press('/');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeHidden();
    // Hints for disabled shortcuts disappear; Ctrl/Cmd+K keeps working.
    await expect(page.locator('[data-nav="inbox"] rs-kbd')).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  });
});

test.describe('M2/M3 keyboard ownership', () => {
  test.beforeEach(async ({ page }) => {
    await freshPreferences(page, { 'rs.sidebar': 'expanded' });
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test('global shortcuts do nothing while a menu is open', async ({ page }) => {
    await page.goto('/inbox');
    await page.getByRole('button', { name: 'Theme' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('[');
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

  test('Tab inside the palette keeps focus on the input and arrows keep working', async ({
    page,
  }) => {
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    const input = page.getByRole('combobox', { name: 'Search commands' });
    await expect(input).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(input).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(input).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(input).toHaveAttribute('aria-activedescendant', 'rs-cmd-go-knowledge');
  });
});

test.describe('M1/M2 confirm dialog (dev gallery)', () => {
  test.skip(EXTERNAL, 'the gallery is not in production builds');

  test('focus starts on Cancel, shortcuts are inert, focus returns to the trigger', async ({
    page,
  }) => {
    await freshPreferences(page, { 'rs.sidebar': 'expanded' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/design-system');
    const trigger = page.getByRole('button', { name: 'Destructive confirm' });
    await trigger.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

    await page.keyboard.press('[');
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeHidden();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});

anonymousTest.describe('M4 announcements', () => {
  anonymousTest(
    'form results are announced through the persistent live region',
    async ({ page }) => {
      await page.goto('/auth/login');
      const region = page.locator('.cdk-live-announcer-element');
      await expect(region).toHaveCount(1);
      await expect(region).toHaveText('');
      await page.getByLabel('Work email').fill('nobody-here@example.com');
      await page.getByRole('textbox', { name: 'Password', exact: true }).fill('a-long-password');
      await page.getByRole('button', { name: 'Sign in' }).click();
      await expect(region).toContainText('email and password do not match');
    },
  );
});
