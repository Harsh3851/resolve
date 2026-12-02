import AxeBuilder from '@axe-core/playwright';
import { anonymousTest, expect, test } from './support/fixtures.js';
import { AUTH_ROUTES, EXTERNAL, SHELL_ROUTES, freshPreferences, openPage } from './support/app.js';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PAGES = [
  ...SHELL_ROUTES,
  ...AUTH_ROUTES,
  '/missing-page',
  ...(EXTERNAL ? [] : ['/design-system']),
];

for (const theme of ['light', 'dark'] as const) {
  test.describe(`axe (${theme})`, () => {
    // Sign-in, a first visit to a lazy route (openPage) and a full axe run of a large page.
    test.describe.configure({ timeout: 60_000 });
    for (const path of PAGES) {
      const runner = AUTH_ROUTES.includes(path) ? anonymousTest : test;
      runner(`${path} has no WCAG A/AA violations`, async ({ page }) => {
        await freshPreferences(page, { 'rs.theme': theme, 'rs.sidebar': 'expanded' });
        // No entrance animations: contrast is measured on final colours without sleeping.
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await openPage(page, path);
        const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        const summary = results.violations.map(
          (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
        );
        expect(summary).toEqual([]);
      });
    }
  });
}

test('overlays, rail, toasts and error banners have no violations', async ({ page }) => {
  // Several full axe runs in one test: allow for a loaded machine.
  test.setTimeout(90_000);
  await freshPreferences(page, { 'rs.sidebar': 'collapsed' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  const check = async (label: string): Promise<void> => {
    const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(results.violations.map((v) => `${label}: ${v.id}`)).toEqual([]);
  };

  await page.route('**/health', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'x', requestId: 'r-1' },
      }),
    }),
  );
  await page.goto('/inbox');
  await expect(page.getByTestId('api-banner')).toBeVisible();
  await check('collapsed rail + API banner');

  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  await check('palette');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Theme' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await check('menu');
  await page.keyboard.press('Escape');

  if (!EXTERNAL) {
    await page.goto('/design-system');
    await page.getByRole('button', { name: 'With action' }).click();
    await expect(page.getByTestId('toast')).toBeVisible();
    await check('toast');
    await page.getByRole('button', { name: 'Destructive confirm' }).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await check('confirm dialog');
  }
});

test('mobile drawer has no violations', async ({ page }) => {
  await freshPreferences(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/inbox');
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.getByTestId('sidebar')).toHaveAttribute('aria-modal', 'true');
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(results.violations.map((v) => v.id)).toEqual([]);
});
