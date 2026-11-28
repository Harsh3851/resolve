import { expect, test } from '@playwright/test';
import { healthResponseSchema, readinessResponseSchema } from '@resolve/shared';

const API_URL = process.env['E2E_API_URL'] ?? 'http://127.0.0.1:3000';

test('API is live and becomes ready (MySQL + Mongo reachable)', async ({ request }) => {
  const health = await request.get(`${API_URL}/health`);
  expect(health.status()).toBe(200);
  expect(healthResponseSchema.parse(await health.json()).status).toBe('ok');

  // The API connects to Mongo in the background; poll readiness instead of sleeping.
  await expect
    .poll(async () => (await request.get(`${API_URL}/ready`)).status(), { timeout: 30_000 })
    .toBe(200);
  const ready = readinessResponseSchema.parse(await (await request.get(`${API_URL}/ready`)).json());
  expect(ready.checks['mysql']?.status).toBe('up');
  expect(ready.checks['mongo']?.status).toBe('up');
});

test('web app loads and reaches the API through the dev proxy', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page).toHaveTitle('Inbox · Resolve');
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
  await expect(page.getByTestId('api-status')).toContainText('online');
  expect(errors).toEqual([]);
});
