import { type ConsoleMessage, type Page, expect } from '@playwright/test';

/** Production-image runs (CI compose) have no dev-only routes such as /design-system. */
export const EXTERNAL = process.env['E2E_EXTERNAL'] === '1';

/** Collects console errors and uncaught page errors; assert `errors` is empty at the end. */
export function trackConsole(page: Page): { errors: string[] } {
  const errors: string[] = [];
  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return { errors };
}

/** Starts from a clean preference state (theme, sidebar) for deterministic layout. */
export async function freshPreferences(
  page: Page,
  prefs: Record<string, string> = {},
): Promise<void> {
  await page.addInitScript((values) => {
    if (sessionStorage.getItem('__rs_e2e_seeded')) return;
    localStorage.clear();
    for (const [k, v] of Object.entries(values)) localStorage.setItem(k, v);
    sessionStorage.setItem('__rs_e2e_seeded', '1');
  }, prefs);
}

export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'page must not scroll horizontally').toBeLessThanOrEqual(0);
}

export const SHELL_ROUTES = [
  '/inbox',
  '/knowledge',
  '/analytics',
  '/settings',
  '/tickets/01JDEMO0000000000000000000',
];
export const AUTH_ROUTES = ['/login', '/signup', '/forgot-password'];
