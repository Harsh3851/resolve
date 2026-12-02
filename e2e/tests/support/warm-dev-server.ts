import { type FullConfig, chromium, expect } from '@playwright/test';
import { EXTERNAL } from './app.js';

/**
 * Global setup: warms the Angular dev server before any test runs. Its readiness check only
 * fetches index.html; the first browser load then makes Vite prebundle the dependencies and
 * serve the app's modules for the first time, which took ~50 s on a loaded machine (later loads:
 * ~1-2 s). Without this, that cost landed inside whichever tests ran first and failed them on
 * their own timeouts. One page load of a public route is enough. Skipped for an external
 * (production-image) stack, which serves prebuilt files.
 */
export default async function warmDevServer(config: FullConfig): Promise<void> {
  if (EXTERNAL) return;
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) return;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ baseURL });
    await page.goto('/auth/login', { timeout: 240_000 });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 60_000 });
  } finally {
    await browser.close();
  }
}
