import { type Browser, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { EXTERNAL, freshPreferences, openPage } from './support/app.js';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { type TestAccount, createAccount, randomIp, signIn } from './support/identity.js';
import { type Desk, addMember, createTicket, openDesk } from './support/ticketing.js';

// Notification centre (ADR-0024): a teammate's new ticket reaches an agent who is on another
// page, live, through the bell, a toast and the Inbox dot; reading it clears the badge, and a
// reload never announces the same item again. Each test has its own workspace.

test.skip(EXTERNAL, 'needs its own accounts and workspace');

const bell = (page: Page) => page.getByTestId('notification-bell');
const badge = (page: Page) => page.getByTestId('notification-badge');
const toast = (page: Page, text: string | RegExp) =>
  page.getByTestId('toast').filter({ hasText: text });

interface Team {
  owner: TestAccount;
  desk: Desk;
  /** The teammate's own API session: the second actor, never the person notified. */
  teammate: Desk;
}

async function team(): Promise<Team> {
  const owner = await createAccount({ displayName: 'Avery Owner' });
  const desk = await openDesk(owner);
  const mate = await addMember(desk, 'agent', 'Tara Teammate');
  const teammate = await openDesk(mate);
  expect(teammate.workspaceId).toBe(desk.workspaceId);
  return { owner, desk, teammate };
}

async function signedIn(browser: Browser, owner: TestAccount, theme: 'light' | 'dark' = 'light') {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Forwarded-For': randomIp() } });
  const page = await context.newPage();
  await freshPreferences(page, { 'rs.theme': theme, 'rs.sidebar': 'expanded' });
  await signIn(page, owner);
  return { context, page };
}

test('a teammate’s new ticket shows up live, opens from the toast, and never re-toasts', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { owner, desk, teammate } = await team();
  const { context, page } = await signedIn(browser, owner);
  try {
    await openPage(page, '/analytics');
    await expect(bell(page)).toHaveAccessibleName('Notifications');
    await expect(badge(page)).toHaveCount(0);

    // The second actor creates a ticket while the agent is on Analytics.
    const first = await createTicket(teammate, {
      subject: `Refund not received ${Date.now().toString(36)}`,
      name: 'Sam Customer',
      text: 'I returned the parcel two weeks ago and still have no refund.',
    });
    await expect(badge(page)).toHaveText('1');
    await expect(bell(page)).toHaveAccessibleName('Notifications, 1 unread');
    const firstToast = toast(page, `New ticket #${String(first.number)} from Sam Customer`);
    await expect(firstToast).toBeVisible();
    await expect(firstToast).toContainText('I returned the parcel');
    await expect(page.getByTestId('nav-alert')).toContainText('1');

    // A reload keeps the unread badge but does not announce the same item again.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(badge(page)).toHaveText('1');
    await page.waitForTimeout(3_500);
    await expect(toast(page, /New ticket/)).toHaveCount(0);

    // The list has it; clicking opens the ticket and the badge drops.
    await bell(page).click();
    const panel = page.getByRole('dialog', { name: 'Notifications' });
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('notification-item')).toHaveCount(1);
    await panel.getByTestId('notification-item').first().click();
    await expect(page).toHaveURL(new RegExp(`/tickets/${first.id}$`));
    await expect(badge(page)).toHaveCount(0);

    // Another ticket while reading this one: the toast's Open goes there and clears it too.
    const second = await createTicket(teammate, {
      subject: `Password reset loop ${Date.now().toString(36)}`,
      name: 'Kai Customer',
    });
    const secondToast = toast(page, `New ticket #${String(second.number)} from Kai Customer`);
    await expect(secondToast).toBeVisible();
    await expect(badge(page)).toHaveText('1');
    await secondToast.getByRole('button', { name: 'Open' }).click();
    await expect(page).toHaveURL(new RegExp(`/tickets/${second.id}$`));
    await expect(badge(page)).toHaveCount(0);

    // Read state is on the server: a fresh load shows nothing unread and nothing to announce.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.waitForTimeout(2_000);
    await expect(badge(page)).toHaveCount(0);
    await expect(toast(page, /New ticket/)).toHaveCount(0);

    // The owner's own ticket is never a notification for the owner.
    await createTicket(desk, { subject: `Own ticket ${Date.now().toString(36)}` });
    await page.waitForTimeout(2_500);
    await expect(badge(page)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('Mark all read, keyboard and Esc in the bell; the empty state when nothing is new', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { owner, teammate } = await team();
  const { context, page } = await signedIn(browser, owner);
  try {
    await openPage(page, '/knowledge');
    await bell(page).click();
    await expect(page.getByTestId('notification-empty')).toContainText('You are all caught up');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Notifications' })).toHaveCount(0);
    await expect(bell(page)).toBeFocused();

    await createTicket(teammate, { name: 'Lee Customer' });
    await createTicket(teammate, { name: 'Ola Customer' });
    await expect(badge(page)).toHaveText('2');
    await page.keyboard.press('Enter'); // the bell still has focus
    const panel = page.getByRole('dialog', { name: 'Notifications' });
    await expect(panel.getByTestId('notification-item')).toHaveCount(2);
    await panel.getByTestId('notification-item').first().focus();
    await page.keyboard.press('ArrowDown');
    await expect(panel.getByTestId('notification-item').nth(1)).toBeFocused();
    await panel.getByTestId('notification-mark-all').click();
    await expect(badge(page)).toHaveCount(0);
    await expect(panel.getByTestId('notification-mark-all')).toHaveCount(0);
    await expect(panel.locator('.item.unread')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

// Review screenshots for the notification centre. Opt-in:
//   DOCS_SCREENSHOTS=1 npm run e2e -- notifications
const SHOTS = process.env['DOCS_SCREENSHOTS'] === '1';
const OUT = fileURLToPath(new URL('../../docs/screenshots/notifications/', import.meta.url));

for (const theme of ['light', 'dark'] as const) {
  test(`screenshots ${theme}`, async ({ browser }) => {
    test.skip(!SHOTS, 'set DOCS_SCREENSHOTS=1 to refresh');
    test.setTimeout(120_000);
    const { owner, teammate } = await team();
    const { context, page } = await signedIn(browser, owner, theme);
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await openPage(page, '/analytics');
      await bell(page).click();
      await expect(page.getByTestId('notification-empty')).toBeVisible();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}empty-desktop-${theme}.png` });
      await page.keyboard.press('Escape');

      await createTicket(teammate, {
        name: 'Sam Customer',
        subject: 'Refund not received',
        text: 'I returned the parcel two weeks ago and still have no refund.',
      });
      await expect(toast(page, /New ticket/)).toBeVisible();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}toast-desktop-${theme}.png` });
      await createTicket(teammate, { name: 'Kai Customer', subject: 'Password reset loop' });
      await expect(badge(page)).toHaveText('2');
      await bell(page).click();
      await expect(page.getByTestId('notification-item')).toHaveCount(2);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}bell-open-desktop-${theme}.png` });
      await page.keyboard.press('Escape');

      await page.setViewportSize({ width: 375, height: 812 });
      await page.waitForTimeout(300);
      await bell(page).click();
      await expect(page.getByTestId('notification-item')).toHaveCount(2);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}bell-open-mobile-375-${theme}.png` });
    } finally {
      await context.close();
    }
  });
}
