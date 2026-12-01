import AxeBuilder from '@axe-core/playwright';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { expectNoHorizontalScroll, freshPreferences } from './support/app.js';
import { createAccount, signIn } from './support/identity.js';

// Settings > Account display name on the real API (T4 task 1).

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe.configure({ timeout: 90_000 });
test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('a member renames themselves in Settings > Account; invalid names are explained', async ({
  page,
}) => {
  const owner = await createAccount({ displayName: 'Avery Owner' });
  await signIn(page, owner);
  await page.goto('/settings/account');
  const form = page.getByTestId('profile-name-form');
  const field = form.getByLabel('Display name');
  await expect(field).toHaveValue('Avery Owner');
  const save = form.getByRole('button', { name: 'Save name' });
  await expect(save).toBeDisabled();

  await test.step('a name without letters is refused before it is sent', async () => {
    await field.fill('---');
    await save.click();
    await expect(form).toContainText('Use at least one letter or digit');
  });

  await test.step('a Unicode name is saved, trimmed, and shown at once', async () => {
    await field.fill('  Zoë Nakamura  ');
    await save.click();
    await expect(page.getByTestId('profile-name-saved')).toHaveText('Name saved');
    await expect(field).toHaveValue('Zoë Nakamura');
    await expect(page.locator('#profile-title')).toHaveText('Zoë Nakamura');
    await expect(save).toBeDisabled();
  });

  await test.step('the API returns the new name after a reload', async () => {
    await page.reload();
    await expect(page.getByTestId('profile-name-form').getByLabel('Display name')).toHaveValue(
      'Zoë Nakamura',
    );
  });

  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(results.violations.map((v) => v.id)).toEqual([]);

  await page.setViewportSize({ width: 375, height: 800 });
  await expect(page.getByTestId('profile-name-form')).toBeVisible();
  await expectNoHorizontalScroll(page);
});
