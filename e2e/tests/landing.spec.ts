import { anonymousTest as test, expect } from './support/fixtures.js';
import { expectNoHorizontalScroll, freshPreferences, trackConsole } from './support/app.js';
import { createAccount } from './support/identity.js';
import { openDesk } from './support/ticketing.js';

// Phase 9 web: the public landing page and the live-demo flow. The demo endpoint does not exist
// yet (feature flag off by default), so the flow runs against a stubbed POST /demo/sessions that
// answers with a real session, exactly as the proposed contract describes.

test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
});

test('signed-out visitors get the landing page: content, sections, theme, mobile', async ({
  page,
}) => {
  const { errors } = trackConsole(page);
  await page.goto('/');
  await expect(page).toHaveTitle('The AI support desk that shows its work · Resolve');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'The AI support desk that shows its work.',
  );
  await expect(page.getByTestId('landing-demo')).toHaveAttribute('href', '/demo');
  await expect(page.getByTestId('landing-signup')).toHaveAttribute('href', '/auth/signup');
  await expect(page.getByTestId('landing-github')).toContainText('coming soon');
  // The product picture is one image for assistive tech, with nothing focusable inside.
  const shot = page.getByRole('img', { name: /live inbox and an AI draft/ });
  await expect(shot).toBeVisible();
  await expect(shot.locator('a, button, input, [tabindex]')).toHaveCount(0);
  // Static SEO / Open Graph tags (crawlers do not run the app).
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', /Resolve/);
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute(
    'content',
    'summary_large_image',
  );

  await test.step('section links scroll and move focus to the section', async () => {
    await page.getByRole('navigation', { name: 'Page sections' }).getByText('Architecture').click();
    await expect(page.locator('#architecture')).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Under the hood' })).toBeInViewport();
  });

  await test.step('the skip link is the first stop and lands on the heading', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
  });

  await test.step('the theme switch flips light and dark', async () => {
    const before = await page.locator('html').getAttribute('data-theme');
    await page.getByRole('button', { name: /Use (dark|light) theme/ }).click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', before ?? '');
  });

  await test.step('375 px: no horizontal scroll, CTAs stay reachable', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    await expectNoHorizontalScroll(page);
    await expect(page.getByTestId('landing-demo')).toBeInViewport();
    await expect(page.getByTestId('landing-signup-nav')).toBeVisible();
  });
  expect(errors).toEqual([]);
});

test('signed-in people skip the landing page; signed-out deep links still ask to sign in', async ({
  page,
}) => {
  await page.goto('/inbox');
  await expect(page).toHaveURL(/\/auth\/login\?returnUrl=%2Finbox/);
  const owner = await createAccount({ workspaceName: 'Landing Desk' });
  const res = await page.request.post('/api/v1/auth/login', {
    data: { email: owner.email, password: owner.password },
  });
  expect(res.status()).toBe(200);
  await page.goto('/');
  await expect(page).toHaveURL(/\/inbox$/);
});

test('the demo is explained, not broken, while the backend is not there (flag off)', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByTestId('landing-demo').click();
  await expect(page).toHaveURL(/\/demo$/);
  await expect(page.getByTestId('demo-unavailable')).toContainText('not open yet');
  await expect(page.getByRole('link', { name: 'Sign up' })).toHaveAttribute('href', '/auth/signup');
});

test('demo (flag on, stubbed endpoint): explicit start, banner, 6-step tour, reset notice', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'Demo Desk' });
  const desk = await openDesk(owner);
  let calls = 0;
  await page.route('**/api/v1/demo/sessions', async (route) => {
    calls++;
    // A real session (the refresh cookie lands in this browser) wrapped in the demo envelope.
    const login = await page.request.post('/api/v1/auth/login', {
      data: { email: owner.email, password: owner.password },
    });
    const session: unknown = await login.json();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        session,
        demo: {
          workspaceId: desk.workspaceId,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
      }),
    });
  });
  await page.addInitScript(() => {
    localStorage.setItem('rs.flags.demo', '1');
  });

  await page.goto('/demo');
  // Opening the page creates nothing: only the button does.
  await expect(page.getByTestId('demo-start')).toBeVisible();
  expect(calls).toBe(0);
  await page.getByTestId('demo-start').click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(calls).toBe(1);

  const banner = page.getByTestId('demo-banner');
  await expect(banner).toContainText(/Demo workspace: resets in (29|30) min/);
  const tour = page.getByTestId('demo-tour');
  await expect(tour).toContainText('Step 1 of 6');
  await expect(tour.getByRole('heading', { name: 'The live inbox' })).toBeVisible();

  await test.step('the tour walks inbox, ticket, AI, approval, knowledge base, widget', async () => {
    for (const title of ['Open a ticket', 'Triage and a cited draft', 'Approve, with review']) {
      await tour.getByTestId('demo-tour-next').click();
      await expect(tour.getByRole('heading', { name: title })).toBeVisible();
    }
    await tour.getByTestId('demo-tour-next').click();
    await expect(page).toHaveURL(/\/knowledge$/);
    await expect(tour).toContainText('Step 5 of 6');
    await tour.getByTestId('demo-tour-next').click();
    await expect(page).toHaveURL(/\/settings\/widget$/);
    await expect(page.locator('[data-testid="widget-preview"][data-tour-target]')).toBeVisible();
    await expect(tour.getByTestId('demo-tour-next')).toHaveText('Finish');
    await tour.getByTestId('demo-tour-next').click();
    await expect(tour).toHaveCount(0);
  });

  await test.step('the banner survives a reload and offers the tour again', async () => {
    await page.reload();
    await expect(banner).toBeVisible();
    await banner.getByRole('button', { name: 'Take the tour' }).click();
    await expect(tour).toContainText('Step 1 of 6');
    // Escape closes it from the keyboard, wherever focus is.
    await page.keyboard.press('Escape');
    await expect(tour).toHaveCount(0);
  });

  await test.step('after the reset time the banner says so and offers a new demo', async () => {
    await page.evaluate(() => {
      const raw = localStorage.getItem('rs.demo') ?? '{}';
      const demo = JSON.parse(raw) as Record<string, string>;
      localStorage.setItem(
        'rs.demo',
        JSON.stringify({ ...demo, expiresAt: new Date(Date.now() - 1000).toISOString() }),
      );
    });
    await page.reload();
    await expect(banner).toContainText('This demo workspace has reset');
    await banner.getByRole('button', { name: 'Start a new demo' }).click();
    await expect(page).toHaveURL(/\/demo$/);
  });
  await desk.api.dispose();
});
