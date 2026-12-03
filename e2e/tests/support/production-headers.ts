import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { EXTERNAL } from './app.js';

/**
 * The headers Cloudflare Pages sends with every page of the dashboard: the `/*` block of
 * apps/web/public/_headers (generated from deploy/nginx/security-headers.conf). The Angular dev
 * server sends none, which is how a CSP that blocked every attachment preview reached production
 * unnoticed; tests that depend on the CSP apply these to the documents they load.
 */
export function productionHeaders(): Record<string, string> {
  const file = readFileSync(new URL('../../../apps/web/public/_headers', import.meta.url), 'utf8');
  const headers: Record<string, string> = {};
  let inAll = false;
  for (const line of file.split('\n')) {
    if (line.startsWith('#') || line.trim() === '') continue;
    if (!line.startsWith(' ')) {
      inAll = line.trim() === '/*';
      continue;
    }
    const m = /^\s+([A-Za-z-]+):\s*(.+)$/.exec(line);
    if (inAll && m?.[1] && m[2]) headers[m[1].toLowerCase()] = m[2];
  }
  if (!headers['content-security-policy']) throw new Error('_headers has no CSP for /*');
  return headers;
}

/** The production CSP of the dashboard. */
export const productionCsp = (): string => productionHeaders()['content-security-policy'] ?? '';

/**
 * Serves every document of the dashboard origin with the production headers (CSP included), like
 * Cloudflare Pages does. A stack that already sends them (E2E_EXTERNAL: the nginx image) is left
 * alone. Records CSP violations in `window.__csp` for the test to read.
 */
export async function applyProductionHeaders(page: Page, origin: string): Promise<void> {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __csp?: string[] };
      (w.__csp ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  if (EXTERNAL) return;
  const headers = productionHeaders();
  await page.route(
    (url) => url.origin === origin,
    async (route) => {
      if (route.request().resourceType() !== 'document') {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), ...headers } });
    },
  );
}

/** CSP violations recorded on the page since it loaded (see applyProductionHeaders). */
export function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
}
