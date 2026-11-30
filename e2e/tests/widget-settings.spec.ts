import { anonymousTest as test, expect } from './support/fixtures.js';
import { freshPreferences } from './support/app.js';
import { createAccount, signIn } from './support/identity.js';
import { addMember, openDesk } from './support/ticketing.js';

// Phase 7 web: the chat widget settings against the real API.

// These flows drive the real API, its job queue and the live stream: give each test room for a
// loaded CI machine (explicit per-test timeouts below still win). No fixed waits for state.
test.describe.configure({ timeout: 90_000 });
test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
});

test('widget settings: enable, origins, live preview, snippet, key rotation, identity secret once', async ({
  page,
  browser,
}) => {
  const owner = await createAccount({ workspaceName: 'Widget Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);
  await page.goto('/settings/widget');

  await page.getByTestId('widget-toggle').click();
  await expect(page.getByTestId('widget-status')).toContainText('On');
  const snippet = page.getByTestId('widget-snippet');
  await expect(snippet).toContainText('data-workspace-key="rs_pk_');
  const firstKey = await snippet.textContent();

  await page.getByTestId('widget-origin-input').fill('http://shop.example.com');
  await page.getByTestId('widget-origin-input').press('Enter');
  await expect(page.getByTestId('widget-origin-error')).toContainText('https');
  await page.getByTestId('widget-origin-input').fill('https://shop.example.com/');
  await page.getByTestId('widget-origin-input').press('Enter');
  await expect(page.getByTestId('widget-origins')).toContainText('https://shop.example.com');

  await page.getByTestId('widget-title').fill('Help from Acme');
  await expect(page.getByTestId('widget-preview')).toContainText('Help from Acme');
  await page.getByLabel('Accent colour').fill('#ffff00');
  await expect(page.getByTestId('widget-contrast')).toContainText('below 4.5:1');
  await page.getByLabel('Accent colour').fill('#0f766e');
  await expect(page.getByTestId('widget-contrast')).toHaveCount(0);
  await page.getByTestId('widget-save').click();
  await page.reload();
  await expect(page.getByTestId('widget-title')).toHaveValue('Help from Acme');

  await page.getByTestId('widget-rotate-key').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Rotate key' }).click();
  await expect(snippet).not.toHaveText(firstKey ?? '');

  await page.getByTestId('widget-rotate-secret').click();
  await expect(page.getByTestId('widget-secret')).toContainText('shown only once');
  await page.getByRole('button', { name: 'I have stored it' }).click();
  await expect(page.getByTestId('widget-secret')).toHaveCount(0);
  await expect(page.getByTestId('widget-identity')).toContainText('Secret: set');

  const agent = await addMember(desk, 'agent', 'Wes Agent');
  const ctx = await browser.newContext();
  const agentPage = await ctx.newPage();
  await signIn(agentPage, agent);
  await agentPage.goto('/settings/widget');
  await expect(agentPage.getByTestId('no-access')).toBeVisible();
  await ctx.close();
  await desk.api.dispose();
});
