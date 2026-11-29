import { anonymousTest, expect, test } from './support/fixtures.js';
import { fileURLToPath } from 'node:url';
import { EXTERNAL, freshPreferences } from './support/app.js';

// Writes the Phase 1 review screenshots to docs/screenshots/phase-1. Opt-in:
//   DOCS_SCREENSHOTS=1 npm run e2e -- docs-screenshots
test.skip(process.env['DOCS_SCREENSHOTS'] !== '1' || EXTERNAL, 'set DOCS_SCREENSHOTS=1 to refresh');

const OUT = fileURLToPath(
  new URL(
    `../../docs/screenshots/${process.env['DOCS_SCREENSHOTS_DIR'] ?? 'phase-2'}/`,
    import.meta.url,
  ),
);
const SHOTS = [
  { name: 'shell', path: '/inbox', fullPage: false },
  { name: 'design-system', path: '/design-system', fullPage: true },
  { name: 'settings', path: '/settings/preferences', fullPage: false },
  { name: 'members', path: '/settings/members', fullPage: false },
  { name: 'account', path: '/settings/account', fullPage: false },
  { name: 'api-keys', path: '/settings/api-keys', fullPage: false },
  { name: 'login', path: '/auth/login', fullPage: false },
  { name: 'signup', path: '/auth/signup', fullPage: false },
];
const SIZES = [
  { label: 'desktop-1440', width: 1440, height: 900 },
  { label: 'mobile-375', width: 375, height: 812 },
];

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    for (const shot of SHOTS) {
      const runner = shot.path.startsWith('/auth') ? anonymousTest : test;
      runner(`${shot.name} ${size.label} ${theme}`, async ({ page }) => {
        await freshPreferences(page, { 'rs.theme': theme, 'rs.sidebar': 'expanded' });
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(shot.path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(300);
        await page.screenshot({
          path: `${OUT}${shot.name}-${size.label}-${theme}.png`,
          fullPage: shot.fullPage,
          animations: 'disabled',
        });
      });
    }
  }
  test(`command palette desktop ${theme}`, async ({ page }) => {
    await freshPreferences(page, { 'rs.theme': theme, 'rs.sidebar': 'expanded' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}command-palette-desktop-1440-${theme}.png` });
  });
  test(`mobile drawer ${theme}`, async ({ page }) => {
    await freshPreferences(page, { 'rs.theme': theme });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/inbox');
    await page.getByTestId('sidebar-toggle').click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}drawer-mobile-375-${theme}.png` });
  });
}
