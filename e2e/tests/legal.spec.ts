import { anonymousTest, expect, test } from './support/fixtures.js';
import { expectNoHorizontalScroll, freshPreferences, trackConsole } from './support/app.js';

// Launch P0: public privacy notice and terms (outside the auth guard), linked from the landing
// footer, the sign-up form and the signed-in user menu; signed-out unknown URLs get a public 404.

anonymousTest.describe.configure({ timeout: 90_000 });

anonymousTest.beforeEach(async ({ page }) => {
  await freshPreferences(page);
});

anonymousTest('signed out: privacy notice and terms are public and complete', async ({ page }) => {
  const { errors } = trackConsole(page);
  await page.goto('/privacy');
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page).toHaveTitle('Privacy notice · Resolve');
  const notice = page.getByTestId('privacy-notice');
  await expect(notice.getByRole('heading', { level: 1 })).toHaveText('Privacy notice');
  await expect(notice).toContainText(/Effective date: \d{2}-\d{2}-\d{4}/);
  await expect(notice).toContainText('no service level agreement');
  await expect(notice).toContainText('Digital Personal Data Protection Act, 2023');
  await expect(notice).toContainText('resolve.support.demo@gmail.com');
  const providers = notice.getByRole('region', { name: 'Service providers' });
  for (const name of ['Groq', 'Google (Gemini API)', 'Cloudflare Workers AI', 'Google (Gmail)']) {
    await expect(providers.getByRole('rowheader', { name })).toBeVisible();
  }
  const retention = notice.getByRole('region', { name: 'Retention periods' });
  await expect(retention).toContainText('30 days before it is permanently purged');
  await expect(retention).toContainText('400 days');

  await test.step('contents links scroll within the page', async () => {
    await page.getByRole('navigation', { name: 'On this page' }).getByText('AI processing').click();
    await expect(page.locator('#ai')).toBeFocused();
    await expect(page).toHaveURL(/\/privacy$/);
  });

  await test.step('terms, with the acceptable-use rules', async () => {
    await page
      .getByRole('navigation', { name: 'Legal' })
      .getByRole('link', { name: 'Terms' })
      .click();
    await expect(page).toHaveURL(/\/terms$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Terms of service');
    await expect(page.locator('#acceptable-use')).toContainText('spam');
    await expect(page.getByTestId('terms')).toContainText('laws of India');
  });

  await test.step('375 px: no horizontal page scroll', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    for (const path of ['/privacy', '/terms']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expectNoHorizontalScroll(page);
    }
  });
  expect(errors).toEqual([]);
});

anonymousTest('landing footer and sign-up link the legal pages', async ({ page }) => {
  await page.goto('/');
  const footer = page.getByRole('navigation', { name: 'Footer' });
  await footer.getByRole('link', { name: 'Privacy' }).click();
  await expect(page).toHaveURL(/\/privacy$/);

  await page.goto('/auth/signup');
  const legal = page.getByTestId('signup-legal');
  await expect(legal).toContainText('By creating an account you agree to the Terms of service');
  await expect(legal.getByRole('link', { name: /Terms of service/ })).toHaveAttribute(
    'href',
    '/terms',
  );
  await expect(legal.getByRole('link', { name: /Privacy notice/ })).toHaveAttribute(
    'href',
    '/privacy',
  );
});

anonymousTest(
  'signed out: unknown URLs get a public 404, app pages still ask to sign in',
  async ({ page }) => {
    await page.goto('/no-such-page/at-all');
    await expect(page.getByTestId('public-not-found')).toContainText('Page not found');
    // The path is attacker-chosen text: never echoed back on our domain.
    await expect(page.getByTestId('public-not-found')).not.toContainText('no-such-page');
    await expect(page).toHaveURL(/\/no-such-page\/at-all$/);
    await page.goto('/settings/account');
    await expect(page).toHaveURL(/\/auth\/login\?returnUrl=%2Fsettings%2Faccount/);
  },
);

test('signed in: the user menu opens the legal pages; unknown URLs keep the app 404', async ({
  page,
}) => {
  await page.goto('/inbox');
  await page.getByTestId('user-menu').click();
  await page.getByRole('menuitem', { name: 'Privacy notice' }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacy notice');
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveCount(0);
  await page.getByTestId('public-back').click();
  await expect(page).toHaveURL(/\/inbox$/);
  await page.goto('/no-such-page');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.getByTestId('public-not-found')).toHaveCount(0);
});
