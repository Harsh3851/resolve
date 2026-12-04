import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { anonymousTest, expect, test } from './support/fixtures.js';
import { expectNoHorizontalScroll, freshPreferences, trackConsole } from './support/app.js';
import { createAccount, signIn } from './support/identity.js';
import { addMember, bearer, createTicket, openDesk } from './support/ticketing.js';

// Launch UI (T2): Analytics on the real reporting API, Settings > Webhooks, account deletion,
// verifying knowledge articles for AI from the list, and the 375 px layout fixes.

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function axe(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(results.violations.map((v) => `${label}: ${v.id}`)).toEqual([]);
}

test.describe.configure({ timeout: 120_000 });

anonymousTest(
  'analytics: real summary after a recount, reporting settings, CSV export',
  async ({ page }) => {
    // Waits for a real background rollup and runs two axe/viewport checks: slow on a busy box.
    test.setTimeout(240_000);
    const { errors } = trackConsole(page);
    await freshPreferences(page);
    const owner = await createAccount({ workspaceName: 'Analytics Desk' });
    const desk = await openDesk(owner);
    await signIn(page, owner);
    await page.goto('/analytics');
    await expect(page.getByRole('heading', { level: 1, name: 'Analytics' })).toBeVisible();
    await expect(page.getByText('Not connected yet')).toHaveCount(0);
    await expect(page.getByTestId('analytics-range-text')).toContainText('days counted in UTC');

    await test.step('the empty range offers a recount; the numbers then come from the API', async () => {
      // The ticket comes after the empty page is on screen. The scheduler rolls workspaces up at
      // every quarter hour of the wall clock: a ticket created just before one was counted
      // before the page loaded, and the empty state this step starts from never showed.
      await expect(page.getByTestId('analytics-empty')).toContainText('No activity in this range');
      await createTicket(desk, { subject: 'Where is my invoice?', priority: 'high' });
      await page
        .getByTestId('analytics-empty')
        .getByRole('button', { name: /Recount/ })
        .click();
      await expect(page.getByTestId('toast').filter({ hasText: 'Recount started' })).toBeVisible();
      await expect(async () => {
        await page.reload();
        await expect(page.locator('[data-kpi="created"] .kpi-value')).toHaveText('1', {
          timeout: 3_000,
        });
      }).toPass({ timeout: 60_000 });
      // Created through the API, so the channel is API.
      await expect(page.getByTestId('analytics-volume')).toContainText('API 1');
      await expect(page.getByTestId('analytics-priority')).toContainText('High');
      // No AI-first chats here: the AI chat card says so instead of showing empty rates.
      await expect(page.getByTestId('ai-chat-analytics-empty')).toContainText(
        'No AI-first chats in this range',
      );
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(page.getByTestId('ai-chat-analytics')).toBeVisible();
        await axe(page, `analytics with the AI chat card at ${String(width)} px`);
        await expectNoHorizontalScroll(page);
      }
    });

    await test.step('range presets', async () => {
      await page.getByRole('button', { name: '7 days' }).click();
      await expect(page.getByRole('button', { name: '7 days' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(page.locator('[data-kpi="created"] .kpi-value')).toHaveText('1');
    });

    await test.step('CSV export downloads the daily totals', async () => {
      const download = page.waitForEvent('download');
      await page.getByTestId('analytics-export').click();
      await page.getByRole('menuitem', { name: 'Daily totals (CSV)' }).click();
      expect((await download).suggestedFilename()).toMatch(
        /^analytics-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/,
      );
    });

    await test.step('owners change CSAT surveys and the reporting time zone', async () => {
      const settings = page.getByTestId('analytics-settings');
      await settings.getByTestId('analytics-csat-toggle').uncheck();
      await expect(page.getByTestId('toast').filter({ hasText: 'surveys off' })).toBeVisible();
      await settings.getByTestId('analytics-timezone').selectOption('Asia/Kolkata');
      await expect(page.getByTestId('analytics-range-text')).toContainText('Asia/Kolkata');
      const res = await desk.api.get(`/api/v1/workspaces/${desk.workspaceId}/analytics/settings`, {
        headers: bearer(desk),
      });
      expect(await res.json()).toEqual({ timezone: 'Asia/Kolkata', csatEnabled: false });
    });

    // After the time zone change the range is being recounted, so the panels may be empty here;
    // the AI chat card itself was checked above.
    for (const width of [1280, 768, 375]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(page.getByTestId('analytics-kpis')).toBeVisible();
      await axe(page, `analytics at ${String(width)} px`);
      await expectNoHorizontalScroll(page);
    }
    expect(errors).toEqual([]);
  },
);

anonymousTest(
  'analytics: viewers read the numbers without the owner settings',
  async ({ page }) => {
    await freshPreferences(page);
    const owner = await createAccount({ workspaceName: 'Viewer Analytics' });
    const desk = await openDesk(owner);
    const viewer = await addMember(desk, 'viewer', 'Vic Viewer');
    await signIn(page, viewer);
    await page.goto('/analytics');
    await expect(page.getByTestId('analytics-kpis')).toBeVisible();
    await expect(page.getByTestId('analytics-settings')).toHaveCount(0);
  },
);

test('webhooks: add with the secret shown once, edit, disable, enable, delete', async ({
  page,
}) => {
  const { errors } = trackConsole(page);
  await page.goto('/settings/webhooks');
  await expect(page.getByRole('heading', { level: 1, name: 'Webhooks' })).toBeVisible();
  await expect(page.getByTestId('webhook-docs')).toContainText('X-Resolve-Event-Id');

  const url = `https://example.com/hooks/resolve-${Date.now().toString(36)}`;
  await test.step('add an endpoint: the signing secret is shown once', async () => {
    const form = page.getByTestId('webhook-create-form');
    await form.getByLabel('Endpoint URL').fill(url);
    await form.getByLabel(/Description/).fill('CRM sync');
    await form.getByRole('checkbox', { name: /sla\.breached/ }).check();
    await form.getByRole('button', { name: 'Add endpoint' }).click();
    const secret = page.getByTestId('webhook-secret-value');
    await expect(secret).toHaveText(/^whsec_/);
    await expect(page.locator('#webhook-secret-title')).toBeFocused();
    await page.getByRole('button', { name: 'I have stored it' }).click();
    await expect(secret).toHaveCount(0);
  });

  const row = page.locator(`[data-testid="webhook-row"][data-url="${url}"]`);
  await expect(row).toContainText('3 events');
  await expect(row.getByTestId('webhook-state')).toHaveText('Active');

  await test.step('edit the events', async () => {
    await row.getByTestId('webhook-menu').click();
    await page.getByRole('menuitem', { name: 'Edit' }).click();
    const edit = row.locator('[data-testid^="webhook-edit-"]');
    await edit.getByRole('checkbox', { name: /sla\.breached/ }).uncheck();
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Endpoint updated' })).toBeVisible();
    await expect(row).toContainText('2 events');
  });

  await test.step('disable and enable', async () => {
    await row.getByTestId('webhook-menu').click();
    await page.getByRole('menuitem', { name: 'Disable' }).click();
    await expect(row.getByTestId('webhook-state')).toHaveText('Disabled');
    await expect(row.getByTestId('webhook-test')).toBeDisabled();
    await row.getByTestId('webhook-menu').click();
    await page.getByRole('menuitem', { name: 'Enable' }).click();
    await expect(row.getByTestId('webhook-state')).toHaveText('Active');
  });

  await test.step('rotate the secret', async () => {
    await row.getByTestId('webhook-menu').click();
    await page.getByRole('menuitem', { name: 'Rotate secret' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Rotate secret' }).click();
    await expect(page.getByTestId('webhook-secret')).toContainText('new signing secret');
    await expect(row.getByTestId('webhook-previous-secret')).toBeVisible();
    await page.getByRole('button', { name: 'I have stored it' }).click();
  });

  await test.step('the delivery log is empty until something is sent', async () => {
    await row.getByTestId('webhook-log-toggle').click();
    await expect(row.getByTestId('webhook-deliveries')).toContainText('No deliveries yet');
  });

  await axe(page, 'webhooks');
  await page.setViewportSize({ width: 375, height: 800 });
  await expectNoHorizontalScroll(page);
  await page.setViewportSize({ width: 1280, height: 800 });

  await test.step('delete', async () => {
    await row.getByTestId('webhook-menu').click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete endpoint' }).click();
    await expect(row).toHaveCount(0);
  });
  expect(errors).toEqual([]);
});

anonymousTest('375 px: a webhook disabled by 410 Gone fits the phone width', async ({ page }) => {
  const owner = await createAccount({ workspaceName: 'Hook Phone' });
  const desk = await openDesk(owner);
  const url = `https://example.com/hooks/a-rather-long-receiver-path-${Date.now().toString(36)}`;
  const created = await desk.api.post(`/api/v1/workspaces/${desk.workspaceId}/webhooks`, {
    headers: bearer(desk),
    data: { url, description: 'CRM sync', events: ['ticket.created', 'ticket.resolved'] },
  });
  expect([200, 201]).toContain(created.status());
  // The receiver-disabled state needs a real 410 from a live receiver; the list response is
  // rewritten into that state so the layout can be checked.
  await page.route('**/api/v1/workspaces/*/webhooks', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as { endpoints: Record<string, unknown>[] };
    const endpoints = body.endpoints.map((e) => ({
      ...e,
      enabled: false,
      disabledReason: 'gone',
      disabledAt: '2026-12-01T16:36:00.000Z',
      consecutiveFailures: 3,
    }));
    return route.fulfill({ response, json: { endpoints } });
  });
  await signIn(page, owner);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/settings/webhooks');
  const row = page.locator(`[data-testid="webhook-row"][data-url="${url}"]`);
  await expect(row.getByTestId('webhook-state')).toHaveText('Disabled');
  await expect(row.getByTestId('webhook-disabled')).toContainText(
    /410 Gone, so Resolve stopped sending on .+\. Fix the receiver/,
  );
  await expectNoHorizontalScroll(page);
  const menu = await row.getByTestId('webhook-menu').boundingBox();
  expect(menu).not.toBeNull();
  expect((menu?.x ?? 0) + (menu?.width ?? 0)).toBeLessThanOrEqual(375);
});

anonymousTest('agents cannot open Settings > Webhooks', async ({ page }) => {
  const owner = await createAccount({ workspaceName: 'Hook Roles' });
  const agent = await addMember(await openDesk(owner), 'agent', 'Ada Agent');
  await signIn(page, agent);
  await page.goto('/settings/webhooks');
  await expect(page).toHaveURL(/\/settings\/no-access/);
});

anonymousTest('delete my account: wrong password, last owner, then success', async ({ page }) => {
  await freshPreferences(page);
  const owner = await createAccount({ workspaceName: 'Shared Desk' });
  const desk = await openDesk(owner);
  const agent = await addMember(desk, 'agent', 'Ada Agent');
  await signIn(page, owner);
  await page.goto('/settings/account');
  const section = page.getByTestId('delete-account');
  await expect(section).toContainText('purged after 30 days');

  await test.step('a wrong password is marked on its field', async () => {
    await section.getByLabel('Your email address').fill(owner.email);
    await section.getByLabel('Your password').fill('Not-the-password-1');
    await section.getByTestId('delete-account-submit').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete my account' }).click();
    await expect(section).toContainText('The password is not correct.');
  });

  await test.step('the only owner of a shared workspace must transfer first', async () => {
    await section.getByLabel('Your password').fill(owner.password);
    await section.getByTestId('delete-account-submit').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete my account' }).click();
    const callout = page.getByTestId('delete-last-owner');
    await expect(callout).toContainText('Transfer ownership or delete the workspace first');
    await callout.getByRole('button', { name: 'Manage Shared Desk' }).click();
    await expect(page).toHaveURL(/\/settings\/danger$/);
  });

  await test.step('the agent (no sole ownership elsewhere) deletes their account', async () => {
    await page.context().clearCookies();
    await signIn(page, agent);
    await page.goto('/settings/account');
    const s = page.getByTestId('delete-account');
    await s.getByLabel('Your email address').fill(agent.email);
    await s.getByLabel('Your password').fill(agent.password);
    await s.getByTestId('delete-account-submit').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete my account' }).click();
    await expect(page).toHaveURL(/\/\?account=deleted$/);
    await expect(page.getByTestId('account-deleted')).toContainText('Your account was deleted');
    const login = await page.request.post('/api/v1/auth/login', {
      data: { email: agent.email, password: agent.password },
    });
    expect(login.status()).toBe(401);
  });
});

anonymousTest('knowledge: verify an article for AI from the list', async ({ page }) => {
  const owner = await createAccount({ workspaceName: 'Verify Desk' });
  const desk = await openDesk(owner);
  const title = `Billing policy ${Date.now().toString(36)}`;
  const created = await desk.api.post(`/api/v1/workspaces/${desk.workspaceId}/kb/documents`, {
    headers: bearer(desk),
    data: {
      title,
      body: '# Billing\n\nDuplicate charges are refunded within 5 business days.',
      status: 'published',
      visibility: 'public',
    },
  });
  expect([200, 201]).toContain(created.status());
  await signIn(page, owner);
  await page.goto('/knowledge');
  await expect(page.getByTestId('kb-verify-note')).toContainText(
    'Only verified articles can back policy statements in AI replies',
  );
  const row = page.locator(`[data-testid="kb-doc-row"][data-title="${title}"]`);
  await row.getByTestId('kb-row-verify').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Verify for AI' }).click();
  await expect(row.getByTestId('kb-row-verified')).toHaveText(/Verified for AI/);
  await page.reload();
  await expect(row.getByTestId('kb-row-verified')).toHaveText(/Verified for AI/);
  await row.getByTestId('kb-row-unverify').click();
  await expect(row.getByTestId('kb-row-verified')).toHaveCount(0);
});

anonymousTest('375 px: the inbox board scrolls inside itself, not the page', async ({ page }) => {
  const owner = await createAccount({ workspaceName: 'Board Desk' });
  const desk = await openDesk(owner);
  await createTicket(desk, { subject: 'Board ticket one' });
  await createTicket(desk, { subject: 'Board ticket two', priority: 'urgent' });
  await signIn(page, owner);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/inbox');
  await page.getByTestId('mode-board').click();
  await expect(page.getByTestId('ticket-board')).toBeVisible();
  await expectNoHorizontalScroll(page);
});
