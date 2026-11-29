import { expect, test } from './support/fixtures.js';
import { freshPreferences } from './support/app.js';

test.describe('keyboard', () => {
  test.beforeEach(async ({ page }) => {
    await freshPreferences(page, { 'rs.sidebar': 'expanded' });
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test('⌘K / Ctrl+K opens the palette, arrows move, Enter navigates, Esc closes', async ({
    page,
  }) => {
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();
    const input = dialog.getByRole('combobox', { name: 'Search commands' });
    await expect(input).toBeFocused();

    // First option active; ArrowDown moves the active descendant.
    await expect(input).toHaveAttribute('aria-activedescendant', 'rs-cmd-go-inbox');
    await page.keyboard.press('ArrowDown');
    await expect(input).toHaveAttribute('aria-activedescendant', 'rs-cmd-go-knowledge');
    await expect(dialog.locator('#rs-cmd-go-knowledge')).toHaveAttribute('aria-selected', 'true');

    await input.fill('analyt');
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/analytics$/);

    await page.keyboard.press('ControlOrMeta+k');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('palette runs actions and returns focus to the trigger', async ({ page }) => {
    await page.goto('/inbox');
    const trigger = page.getByTestId('search-trigger');
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await dialog.getByRole('combobox').fill('dark theme');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await trigger.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();

    await trigger.click();
    await dialog.getByRole('combobox').fill('qqqzzz');
    await expect(dialog.getByText('No commands match')).toBeVisible();
  });

  test('shell is fully operable from the keyboard', async ({ page }) => {
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();

    // Skip link is the first stop and moves focus to the main region.
    await page.keyboard.press('Tab');
    const skip = page.getByRole('button', { name: 'Skip to content' });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();

    // Tab order reaches the main navigation; Enter follows the link.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    let reached = false;
    for (let i = 0; i < 15 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await page.evaluate(
        () => document.activeElement?.getAttribute('data-nav') === 'knowledge',
      );
    }
    expect(reached).toBe(true);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/knowledge$/);

    // Focus is visible on keyboard focus.
    const outline = await page
      .locator(':focus')
      .evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline).not.toBe('none');

    // Go-to sequences and the sidebar shortcut.
    await page.locator('#main-content').focus();
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expect(page).toHaveURL(/\/settings\/workspace$/);
    await page.keyboard.press('[');
    await expect(page.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('/');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  });

  test('menus and tabs work with the keyboard', async ({ page }) => {
    await page.goto('/settings/preferences');
    const tabs = page.getByRole('tab');
    await tabs.first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Shortcuts' })).toBeFocused();
    await expect(page.getByRole('tab', { name: 'Shortcuts' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByRole('tabpanel')).toContainText('Keyboard shortcuts');

    await page.getByRole('button', { name: 'Theme' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Theme' })).toBeFocused();
  });
});
