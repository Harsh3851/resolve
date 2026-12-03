import { expect, test } from './support/fixtures.js';
import { EXTERNAL, SHELL_ROUTES, freshPreferences, trackConsole } from './support/app.js';

test.describe('app shell', () => {
  test.beforeEach(async ({ page }) => {
    await freshPreferences(page, { 'rs.sidebar': 'expanded' });
  });

  test('renders sidebar, top bar and the inbox without console errors', async ({ page }) => {
    const { errors } = trackConsole(page);
    await page.goto('/');
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page).toHaveTitle('Inbox · Resolve');
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link', { name: 'Inbox' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('search-trigger')).toBeVisible();
    await expect(page.getByTestId('api-status')).toContainText('API online');
    expect(errors).toEqual([]);
  });

  test('every shell route renders its page without console errors', async ({ page }) => {
    test.setTimeout(120_000);
    const { errors } = trackConsole(page);
    for (const path of SHELL_ROUTES) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    }
    if (!EXTERNAL) {
      await page.goto('/design-system');
      await expect(page.getByRole('heading', { level: 1, name: 'Design system' })).toBeVisible();
    }
    expect(errors).toEqual([]);
  });

  test('sidebar collapses to an icon rail and the choice survives a reload', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/inbox');
    const sidebar = page.getByTestId('sidebar');
    const toggle = page.getByTestId('sidebar-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect((await sidebar.boundingBox())?.width).toBeGreaterThan(200);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAccessibleName('Expand sidebar');
    await expect.poll(async () => (await sidebar.boundingBox())?.width).toBeLessThan(80);
    // Collapsed links keep an accessible name.
    await expect(sidebar.getByRole('link', { name: 'Knowledge' })).toBeVisible();

    await page.reload();
    await expect(page.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(async () => (await sidebar.boundingBox())?.width).toBeLessThan(80);
  });

  test('theme toggle switches to dark and persists after reload', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/inbox');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByRole('button', { name: 'Theme' }).click();
    await page.getByRole('menuitemradio', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(bg);
    await page.getByRole('button', { name: 'Theme' }).click();
    await expect(page.getByRole('menuitemradio', { name: 'Dark' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  test('unknown routes show the 404 page inside the shell', async ({ page }) => {
    await page.goto('/this/does/not/exist');
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    // The page never echoes the requested path (no reflected content on a 404).
    await expect(page.getByText('There is nothing at this address.')).toBeVisible();
    await expect(page.getByText('/this/does/not/exist')).toHaveCount(0);
    await page.getByRole('link', { name: 'Go to inbox' }).click();
    await expect(page).toHaveURL(/\/inbox$/);
  });
});
