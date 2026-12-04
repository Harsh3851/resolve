import { anonymousTest as test, expect } from './support/fixtures.js';
import {
  EXTERNAL,
  expectNoHorizontalScroll,
  freshPreferences,
  trackConsole,
} from './support/app.js';
import { createAccount } from './support/identity.js';
import { outbox } from './support/ticketing.js';

// Phase 9 web: the public landing page and the live-demo flow. The web flag is off by default
// (until the security re-check); e2e turns it on per browser and runs the real demo endpoint
// (DEMO_ENABLED=true in the e2e API only).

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
  // The web demo flag is on by default: the hero offers the live demo.
  await expect(page.getByTestId('landing-demo')).toHaveAttribute('href', '/demo');
  await expect(page.getByTestId('landing-signup')).toHaveAttribute('href', '/auth/signup');
  await expect(page.getByTestId('landing-privacy')).toHaveAttribute('href', '/privacy');
  await expect(page.getByTestId('landing-terms')).toHaveAttribute('href', '/terms');
  await expect(page.getByTestId('landing-github')).toHaveAttribute(
    'href',
    'https://github.com/Harsh3851/resolve',
  );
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
  // The share image: an absolute URL for crawlers, and the file itself is served.
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
    'content',
    /^https:\/\/.+\/og-image\.png$/,
  );
  const image = await page.request.get('/og-image.png');
  expect(image.status()).toBe(200);
  expect(image.headers()['content-type']).toContain('image/png');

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
    await expect(page.getByTestId('landing-signup')).toBeInViewport();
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

test('the demo is explained, not broken, when the API has it switched off (404)', async ({
  page,
}) => {
  // The web flag is on by default; DEMO_ENABLED=false on the server answers 404.
  await page.route('**/api/v1/demo/sessions', (route) =>
    route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'NOT_FOUND', message: 'The live demo is not available' },
      }),
    }),
  );
  await page.goto('/demo');
  await page.getByTestId('demo-start').click();
  await expect(page.getByTestId('demo-unavailable')).toContainText('not open yet');
  await expect(page.getByRole('link', { name: 'Sign up' })).toHaveAttribute('href', '/auth/signup');
});

test('demo (flag on, real endpoint): explicit start, banner, tour, simulated email, limits', async ({
  page,
}) => {
  // The shipped stack runs with the production default DEMO_ENABLED unset; the dev-servers job
  // enables the demo on its API and runs this test there.
  test.skip(EXTERNAL, 'needs DEMO_ENABLED=true on the API; runs in the dev-servers e2e job');
  test.setTimeout(180_000);
  let calls = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/demo/sessions') calls++;
  });
  await page.addInitScript(() => {
    localStorage.setItem('rs.flags.demo', '1');
  });

  // With the flag on, the landing page offers the demo.
  await page.goto('/');
  await expect(page.getByTestId('landing-demo')).toHaveAttribute('href', '/demo');
  await page.getByTestId('landing-demo').click();
  await expect(page).toHaveURL(/\/demo$/);
  // Opening the page creates nothing: only the button does.
  await expect(page.getByTestId('demo-start')).toBeVisible();
  expect(calls).toBe(0);
  await page.getByTestId('demo-start').click();
  await expect(page).toHaveURL(/\/inbox$/, { timeout: 30_000 });
  expect(calls).toBe(1);

  const banner = page.getByTestId('demo-banner');
  await expect(banner).toContainText(/Demo workspace: resets in \d+ min/);
  await expect(banner.getByTestId('demo-budget')).toContainText('changes left');
  const tour = page.getByTestId('demo-tour');
  await expect(tour).toContainText('Step 1 of 6');

  await test.step('the tour walks a seeded ticket, the AI panel, the KB and the widget', async () => {
    await tour.getByTestId('demo-tour-next').click();
    await expect(tour.getByRole('heading', { name: 'Open a ticket' })).toBeVisible();
    // The newest row is a chat the AI never triaged (no draft): the tour must not open it. It
    // outlines and opens a ticket that has a triage result and a proposed draft (finding F5).
    const firstRow = page.getByTestId('ticket-row').first();
    await expect(firstRow).toContainText('Quick question about my order');
    const outlined = page.locator('[data-testid="ticket-row"][data-tour-target]');
    await expect(outlined).toHaveCount(1, { timeout: 15_000 });
    const tourTicketId = await outlined.getAttribute('data-ticket-id');
    expect(tourTicketId).toMatch(/^[a-f0-9]{24}$/);
    expect(tourTicketId).not.toBe(await firstRow.getAttribute('data-ticket-id'));
    await tour.getByRole('button', { name: 'Open a ticket with an AI draft' }).click();
    await expect(page).toHaveURL(new RegExp(`/tickets/${tourTicketId ?? ''}$`));
    await expect(tour.getByRole('heading', { name: 'Triage and a cited draft' })).toBeVisible();
    const panel = page.locator('[data-testid="ai-panel"][data-tour-target]');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    // What the step says is on screen: a triage summary and a proposed draft with citations.
    await expect(panel.getByTestId('ai-triage').getByTestId('ai-summary')).not.toBeEmpty();
    const draft = panel.getByTestId('ai-draft');
    await expect(draft).toHaveAttribute('data-status', 'proposed');
    await expect(draft.getByTestId('ai-draft-body')).not.toBeEmpty();
    await expect(draft.getByTestId('ai-cite').first()).toBeVisible();
    await expect(draft.getByTestId('ai-approve')).toBeVisible();
    await tour.getByTestId('demo-tour-next').click();
    await tour.getByTestId('demo-tour-next').click();
    await expect(page).toHaveURL(/\/knowledge$/);
    await tour.getByTestId('demo-tour-next').click();
    await expect(page).toHaveURL(/\/settings\/widget$/);
    await expect(page.locator('[data-testid="widget-preview"][data-tour-target]')).toBeVisible();
    await tour.getByTestId('demo-tour-next').click();
    await expect(tour).toHaveCount(0);
  });

  await test.step('a reply is never emailed; the banner lists the simulated emails', async () => {
    await page.goto('/inbox');
    await page.getByTestId('ticket-row').first().locator('.subject-link').click();
    const ticketUrl = page.url();
    const text = `Thanks for waiting, this is sorted now (${Date.now().toString(36)}).`;
    await page.getByTestId('composer-text').fill(text);
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('composer-text')).toHaveValue('');
    const reply = page.getByTestId('thread-message').filter({ hasText: text });
    await expect(reply.getByTestId('delivery')).toContainText('Sent', { timeout: 45_000 });
    expect((await outbox()).some((m) => m.text.includes(text))).toBe(false);

    // The list itself, with one recorded email (the real recording is the fixme test below).
    const ticketId = new URL(ticketUrl).pathname.split('/').pop() ?? '';
    await page.route('**/api/v1/demo/session', async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await route.fulfill({
        response: res,
        json: {
          ...body,
          simulatedEmails: [
            {
              to: 'customer@example.com',
              subject: 'Re: your question',
              kind: 'ticket_reply',
              ticketId,
              at: new Date().toISOString(),
            },
          ],
        },
      });
    });
    await page.reload();
    await banner.getByTestId('demo-emails-toggle').click();
    const emails = page.getByTestId('demo-emails');
    await expect(emails).toContainText('never sends email');
    await expect(emails.getByTestId('demo-email')).toContainText('Re: your question');
    await expect(emails.getByRole('link', { name: 'open ticket' })).toHaveAttribute(
      'href',
      `/tickets/${ticketId}`,
    );
    await page.unroute('**/api/v1/demo/session');
  });

  await test.step('blocked actions say they are not available in the demo', async () => {
    await page.goto('/settings/api-keys');
    await page.getByLabel('Key name').fill('Demo key');
    await page.getByRole('button', { name: 'Create key' }).click();
    await expect(page.getByText('not available in the demo').first()).toBeVisible();
  });

  await test.step('the banner survives a reload and offers the tour again; Escape closes it', async () => {
    await page.reload();
    await expect(banner).toBeVisible();
    await banner.getByRole('button', { name: 'Take the tour' }).click();
    await expect(tour).toContainText('Step 1 of 6');
    await page.keyboard.press('Escape');
    await expect(tour).toHaveCount(0);
  });

  await test.step('after the reset time the banner says so and offers a new demo', async () => {
    await page.route('**/api/v1/demo/session', async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await route.fulfill({
        response: res,
        json: { ...body, expiresAt: new Date(Date.now() - 1000).toISOString() },
      });
    });
    await page.reload();
    await expect(banner).toContainText('This demo workspace has reset');
    await banner.getByRole('button', { name: 'Start a new demo' }).click();
    await expect(page).toHaveURL(/\/demo$/);
  });
});

test('demo: a reply sent in the demo is listed under Simulated emails', async ({ page }) => {
  test.fixme(
    true,
    'Backend: a reply in a demo ticket shows Sent and never reaches the outbox, but GET /demo/session lists no simulated email (and no "simulated" note is added); routed to the demo backend team.',
  );
  await page.addInitScript(() => {
    localStorage.setItem('rs.flags.demo', '1');
  });
  await page.goto('/demo');
  await page.getByTestId('demo-start').click();
  await expect(page).toHaveURL(/\/inbox$/, { timeout: 30_000 });
  await page.getByTestId('ticket-row').first().locator('.subject-link').click();
  await page.getByTestId('composer-text').fill('A reply that the demo only simulates.');
  await page.getByTestId('composer-send').click();
  await expect(async () => {
    await page.reload();
    await page.getByTestId('demo-emails-toggle').click();
    await expect(page.getByTestId('demo-email').first()).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 45_000 });
});
