import { anonymousTest, expect, test } from './support/fixtures.js';
import { EXTERNAL, freshPreferences } from './support/app.js';

// Visual baselines (Phase 1 acceptance). Dev build only: the production image has no
// design-system nav entry, so its shell legitimately differs. Update with --update-snapshots.
test.skip(EXTERNAL, 'baselines are recorded against the dev build');

const VIEWS = [
  { name: 'inbox-desktop', path: '/inbox', width: 1440, height: 900 },
  { name: 'inbox-mobile', path: '/inbox', width: 375, height: 812 },
  { name: 'settings-desktop', path: '/settings/preferences', width: 1440, height: 900 },
  { name: 'members-desktop', path: '/settings/members', width: 1440, height: 900 },
  { name: 'login-desktop', path: '/auth/login', width: 1440, height: 900 },
  { name: 'landing-desktop', path: '/', width: 1440, height: 900 },
  { name: 'landing-mobile', path: '/', width: 375, height: 812 },
];

/** Pages for signed-out visitors (no session, no shell). */
const isPublic = (path: string): boolean => path === '/' || path.startsWith('/auth');

for (const theme of ['light', 'dark'] as const) {
  for (const view of VIEWS) {
    const runner = isPublic(view.path) ? anonymousTest : test;
    runner(`${view.name} (${theme})`, async ({ page, context }) => {
      // Connectivity banners are covered by states.spec; baselines show the steady state.
      await context.setOffline(false);
      await freshPreferences(page, { 'rs.theme': theme, 'rs.sidebar': 'expanded' });
      await page.setViewportSize({ width: view.width, height: view.height });
      await page.goto(view.path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      if (!isPublic(view.path)) {
        await expect(page.getByTestId('api-status')).toContainText('API online');
        await expect(page.getByTestId('offline-banner')).toBeHidden();
        // The bell loads in its own chunk once the notification feed has started.
        await expect(page.getByTestId('notification-bell')).toBeVisible();
      }
      if (view.path === '/inbox') {
        // The realtime indicator settles on "Live" once the event stream is open.
        await expect(page.getByTestId('live-indicator')).toHaveAttribute('data-state', 'live');
      }
      if (view.path === '/settings/members')
        await expect(page.getByTestId('member-row')).toHaveCount(1);
      await page.evaluate(() => document.fonts.ready);
      await expect(page).toHaveScreenshot(`${view.name}-${theme}.png`, {
        animations: 'disabled',
        caret: 'hide',
        // Environment data, not layout: API version, per-run email addresses and dates.
        mask: [page.getByTestId('api-status'), page.locator('.row-sub')],
        maxDiffPixelRatio: 0.01,
      });
    });
  }
}
