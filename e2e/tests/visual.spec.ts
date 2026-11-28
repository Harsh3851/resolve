import { expect, test } from '@playwright/test';
import { EXTERNAL, freshPreferences } from './support/app.js';

// Visual baselines (Phase 1 acceptance). Dev build only: the production image has no
// design-system nav entry, so its shell legitimately differs. Update with --update-snapshots.
test.skip(EXTERNAL, 'baselines are recorded against the dev build');

const VIEWS = [
  { name: 'inbox-desktop', path: '/inbox', width: 1440, height: 900 },
  { name: 'inbox-mobile', path: '/inbox', width: 375, height: 812 },
  { name: 'settings-desktop', path: '/settings', width: 1440, height: 900 },
  { name: 'login-desktop', path: '/login', width: 1440, height: 900 },
];

for (const theme of ['light', 'dark'] as const) {
  for (const view of VIEWS) {
    test(`${view.name} (${theme})`, async ({ page, context }) => {
      // Connectivity banners are covered by states.spec; baselines show the steady state.
      await context.setOffline(false);
      await freshPreferences(page, { 'rs.theme': theme, 'rs.sidebar': 'expanded' });
      await page.setViewportSize({ width: view.width, height: view.height });
      await page.goto(view.path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      if (view.path !== '/login') {
        await expect(page.getByTestId('api-status')).toContainText('API online');
        await expect(page.getByTestId('offline-banner')).toBeHidden();
      }
      await page.evaluate(() => document.fonts.ready);
      await expect(page).toHaveScreenshot(`${view.name}-${theme}.png`, {
        animations: 'disabled',
        caret: 'hide',
        // The API version is environment data, not layout.
        mask: [page.getByTestId('api-status')],
        maxDiffPixelRatio: 0.01,
      });
    });
  }
}
