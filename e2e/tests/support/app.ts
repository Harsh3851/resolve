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

/**
 * Budget for a page to finish loading: every app page is a lazily loaded route, so a first visit
 * fetches and evaluates its chunk (on the dev server, unbundled and with dev-mode checks), runs
 * the session guard against the API and only then renders. The heavy dev-only /design-system
 * gallery took longer than the 5 s default expect timeout on a loaded CI runner although nothing
 * was wrong. Sized for that environment, not for retries: a page that never renders still fails.
 * Callers keep their test timeout above it (sign-in + this + their own checks).
 */
export const ROUTE_READY_TIMEOUT_MS = 20_000;

/**
 * Opens a page and waits until its route has rendered: its single h1 (every page, the 404 and the
 * public pages have one) is the readiness signal, so checks that follow (axe) see the real page,
 * never the bootstrap state.
 */
export async function openPage(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({
    timeout: ROUTE_READY_TIMEOUT_MS,
  });
}

/** Makes the page report itself as a background tab (or back), the way a tab switch does. */
export async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (h ? 'hidden' : 'visible'),
    });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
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
  '/tickets/01JDEMO0000000000000000000',
  '/workspaces/new',
  '/settings/account',
  '/settings/preferences',
  '/settings/workspace',
  '/settings/members',
  '/settings/invites',
  '/settings/api-keys',
  '/settings/audit',
  '/settings/danger',
  // Phase 3-9 pages: covered by the same axe, mobile and console sweeps.
  '/knowledge/new',
  '/knowledge/debug',
  '/settings/channels',
  '/settings/widget',
  '/settings/quarantine',
  '/settings/sla',
  '/settings/ai',
  '/settings/ai-calls',
  '/settings/webhooks',
];
export const AUTH_ROUTES = [
  '/auth/login',
  '/auth/signup',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/verify-email',
  '/invite',
  // Public pages (Phase 9): the landing page, the demo start and the CSAT survey.
  '/',
  '/demo',
  '/csat',
  // Legal pages and the signed-out 404 (public, outside the auth guard).
  '/privacy',
  '/terms',
  '/no-such-page',
];
