import { type Browser, type Page, chromium, devices } from '@playwright/test';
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

/** Makes the page report itself as a background tab (or back), the way a tab switch does. */
async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (h ? 'hidden' : 'visible'),
    });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('a deep link or reload onto a ticket reads its notifications: badge, dot and title clear', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { owner, teammate } = await team();
  const { context, page } = await signedIn(browser, owner);
  try {
    await openPage(page, '/analytics');
    const first = await createTicket(teammate, { name: 'Lee Customer' });
    const second = await createTicket(teammate, { name: 'Ola Customer' });
    await expect(badge(page)).toHaveText('2');

    // A fresh load straight onto the first ticket (a link from mail, a bookmark, a reload).
    await page.goto(`/tickets/${first.id}`);
    await expect(badge(page)).toHaveText('1');
    await expect(page.getByTestId('nav-alert')).toContainText('1');

    // The tab in the background shows the one still unread in its title.
    await setHidden(page, true);
    await expect(page).toHaveTitle(/^\(1\) /);
    await setHidden(page, false);

    // Reloading onto the second one clears the rest: no badge, no dot, no title prefix. (Wait
    // for the read itself: before the feed loads there is no badge either.)
    const read = page.waitForResponse(
      (r) => r.url().endsWith(`/notifications/tickets/${second.id}/read`) && r.ok(),
    );
    await page.goto(`/tickets/${second.id}`);
    await read;
    await expect(badge(page)).toHaveCount(0);
    await expect(page.getByTestId('nav-alert')).toHaveCount(0);
    await setHidden(page, true);
    await page.waitForTimeout(500);
    await expect(page).not.toHaveTitle(/^\(/);
  } finally {
    await context.close();
  }
});

test('real browser: the desktop notification fires in a background tab and its click opens the ticket; the chime starts after the toggle', async ({
  baseURL,
}) => {
  test.setTimeout(120_000);
  const { owner, teammate } = await team();
  // Full Chromium (new headless): the default headless shell reports Notification.permission
  // as 'denied' even when the permission is granted, so the app would rightly show nothing.
  const real = await chromium.launch({ channel: 'chromium' });
  const context = await real.newContext({
    ...devices['Desktop Chrome'],
    baseURL,
    extraHTTPHeaders: { 'X-Forwarded-For': randomIp() },
    permissions: ['notifications'],
  });
  // Records what the page asks of the real browser APIs; the real constructors still run.
  await context.addInitScript(() => {
    const w = window as unknown as {
      __notes: { title: string; body: string; instance: Notification }[];
      __audio: AudioContext[];
      __tones: number;
    };
    w.__notes = [];
    w.__audio = [];
    w.__tones = 0;
    const RealNotification = window.Notification;
    class RecordedNotification extends RealNotification {
      constructor(title: string, options?: NotificationOptions) {
        super(title, options);
        w.__notes.push({ title, body: options?.body ?? '', instance: this });
      }
    }
    window.Notification = RecordedNotification;
    const RealAudio = window.AudioContext;
    class RecordedAudio extends RealAudio {
      constructor() {
        super();
        w.__audio.push(this);
      }
    }
    window.AudioContext = RecordedAudio;
    const proto = OscillatorNode.prototype;
    const start: (this: OscillatorNode, when?: number) => void = Reflect.get(proto, 'start');
    proto.start = function (this: OscillatorNode, when?: number) {
      w.__tones += 1;
      start.call(this, when);
    };
  });
  const page = await context.newPage();
  try {
    await freshPreferences(page, { 'rs.theme': 'light', 'rs.sidebar': 'expanded' });
    await signIn(page, owner);
    await openPage(page, '/settings/preferences?section=notifications');
    expect(await page.evaluate(() => Notification.permission)).toBe('granted');

    // The sound switch is the gesture: the audio context is created and running after it.
    await page.getByTestId('notification-sound-toggle').click();
    await expect(page.getByTestId('notification-sound-toggle')).toBeChecked();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const a = (window as unknown as { __audio: AudioContext[] }).__audio;
          return a.map((c) => c.state).join(',');
        }),
      )
      .toBe('running');
    // The confirming chime played its two tones.
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __tones: number }).__tones))
      .toBe(2);

    await page.getByTestId('notification-desktop-toggle').click();
    await expect(page.getByTestId('notification-desktop-toggle')).toBeChecked();
    await expect(page.getByTestId('notification-preview-toggle')).not.toBeChecked();

    await openPage(page, '/analytics');
    await setHidden(page, true);
    const ticket = await createTicket(teammate, {
      name: 'Sam Customer',
      text: 'I returned the parcel two weeks ago and still have no refund.',
    });
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            (window as unknown as { __notes: { title: string; body: string }[] }).__notes.map(
              (n) => `${n.title}|${n.body}`,
            ),
          ),
        { timeout: 15_000 },
      )
      .toEqual([`New ticket #${String(ticket.number)}|`]);
    // Previews are off by default: nothing about the customer or the message on screen.

    // Clicking the system notification (what the browser does on a click) opens the ticket.
    await setHidden(page, false);
    await page.evaluate(() => {
      const [n] = (window as unknown as { __notes: { instance: Notification }[] }).__notes;
      n?.instance.onclick?.(new Event('click'));
    });
    await expect(page).toHaveURL(new RegExp(`/tickets/${ticket.id}$`));
    await expect(badge(page)).toHaveCount(0);
  } finally {
    await context.close();
    await real.close();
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
