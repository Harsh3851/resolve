import { createHmac } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, request as playwrightRequest, test, type Page } from '@playwright/test';
import { accessToken, createAccount, randomIp, signIn } from '../tests/support/identity.js';

// Phase 7: the chat widget embedded on a third-party page (another origin, strict CSP, hostile
// CSS), end to end: launcher, first message, ticket live in the dashboard inbox, agent reply back
// in the widget. playwright.widget.config.ts starts the API, the dashboard and the demo host.

const API_URL = process.env['E2E_API_URL'] ?? 'http://127.0.0.1:3310';
const DEMO_URL = process.env['E2E_DEMO_URL'] ?? 'http://127.0.0.1:4320';

async function enableWidget(origin: string): Promise<{
  key: string;
  owner: Awaited<ReturnType<typeof createAccount>>;
}> {
  const owner = await createAccount({ displayName: 'Wren Owner', workspaceName: 'Widget Desk' });
  const api = await playwrightRequest.newContext({
    baseURL: API_URL,
    extraHTTPHeaders: { 'X-Forwarded-For': randomIp() },
  });
  try {
    const token = await accessToken(api, owner);
    const me = await api.get('/api/v1/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    const workspaceId = ((await me.json()) as { workspaces: { id: string }[] }).workspaces[0]?.id;
    const res = await api.patch(`/api/v1/workspaces/${workspaceId ?? ''}/widget`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { enabled: true, allowedOrigins: [origin], title: 'Acme help', accentColor: '#0f766e' },
    });
    expect(res.status(), await res.text()).toBe(200);
    return { key: ((await res.json()) as { publicKey: string }).publicKey, owner };
  } finally {
    await api.dispose();
  }
}

const demoUrl = (key: string) =>
  `${DEMO_URL}/?key=${encodeURIComponent(key)}&api=${encodeURIComponent(API_URL)}&e2e=1`;

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test('a visitor chats from a third-party page; the ticket goes live in the inbox and the reply comes back', async ({
  browser,
}) => {
  const { key, owner } = await enableWidget(new URL(DEMO_URL).origin);
  // Separate contexts: the visitor's browser and the agent's (axe also needs a context page).
  const host = await (await browser.newContext()).newPage();
  const hostErrors = trackErrors(host);
  await host.goto(demoUrl(key));
  const widget = host.locator('resolve-chat-widget');
  const launcher = widget.getByRole('button', { name: 'Open support chat' });

  await test.step('the launcher keeps its own look under the hostile host CSS', async () => {
    await expect(launcher).toBeVisible();
    const bg = await launcher.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).not.toBe('rgb(255, 0, 0)');
    expect(bg).toBe('rgb(15, 118, 110)');
  });

  const subject = `Parcel missing ${Date.now().toString(36)}`;
  await test.step('open with the keyboard, write the first message and send it', async () => {
    await launcher.focus();
    await host.keyboard.press('Enter');
    const first = widget.getByRole('textbox', { name: 'How can we help?' });
    await expect(first).toBeFocused();
    await first.fill(`${subject}\nOrder 4411 has not arrived. <img src=x onerror=alert(1)>`);
    await widget.getByRole('button', { name: 'Send' }).click();
    const log = widget.getByRole('log', { name: 'Acme help' });
    await expect(log).toContainText(subject);
    // Markup typed by the visitor stays text.
    await expect(log).toContainText('<img src=x onerror=alert(1)>');
    expect(await widget.locator('img').count()).toBe(0);
  });

  const desk = await (
    await browser.newContext({ baseURL: test.info().project.use.baseURL })
  ).newPage();
  await test.step('the ticket appears in the dashboard inbox on the widget channel', async () => {
    await signIn(desk, owner);
    await desk.goto('/inbox');
    const row = desk.locator('[data-testid="ticket-row"]').filter({ hasText: subject });
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.getByRole('link').click();
    await expect(desk.getByTestId('ticket-subject')).toContainText(subject);
  });

  const answer = `We have reshipped order 4411 (${Date.now().toString(36)})`;
  await test.step('the agent reply arrives live in the widget', async () => {
    await desk.getByTestId('composer-text').fill(answer);
    await desk.getByTestId('composer-send').click();
    const log = widget.getByRole('log', { name: 'Acme help' });
    await expect(log).toContainText(answer, { timeout: 15_000 });
  });

  await test.step('accessible: no serious axe violations in the open widget; Escape closes', async () => {
    const results = await new AxeBuilder({ page: host }).include('resolve-chat-widget').analyze();
    const serious = results.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(
      serious.map(
        (v) =>
          `${v.id}: ${v.nodes.map((n) => `${n.target.join(' ')} ${n.failureSummary ?? ''}`).join('; ')}`,
      ),
    ).toEqual([]);
    await host.keyboard.press('Escape');
    await expect(launcher).toBeFocused();
  });

  expect(hostErrors).toEqual([]);
});

test('an origin that is not allowed gets no widget', async ({ browser }) => {
  const { key } = await enableWidget('https://somewhere-else.example');
  const host = await (await browser.newContext()).newPage();
  await host.goto(demoUrl(key));
  // The config request is refused (403 ORIGIN_NOT_ALLOWED), so no launcher is rendered.
  await host.waitForLoadState('networkidle');
  await expect(host.locator('resolve-chat-widget').getByRole('button')).toHaveCount(0);
});

test('a signed-in customer keeps one conversation across navigations with re-signed identities (FC7-M1)', async ({
  browser,
}) => {
  const origin = new URL(DEMO_URL).origin;
  const owner = await createAccount({ displayName: 'Ida Owner', workspaceName: 'Identity Desk' });
  const api = await playwrightRequest.newContext({
    baseURL: API_URL,
    extraHTTPHeaders: { 'X-Forwarded-For': randomIp() },
  });
  const token = await accessToken(api, owner);
  const auth = { Authorization: `Bearer ${token}` };
  const me = await api.get('/api/v1/auth/me', { headers: auth });
  const ws = ((await me.json()) as { workspaces: { id: string }[] }).workspaces[0]?.id ?? '';
  const enabled = await api.patch(`/api/v1/workspaces/${ws}/widget`, {
    headers: auth,
    data: { enabled: true, allowedOrigins: [origin], title: 'Acme help' },
  });
  const key = ((await enabled.json()) as { publicKey: string }).publicKey;
  const secret = (
    (await (
      await api.post(`/api/v1/workspaces/${ws}/widget/identity-secret/rotate`, { headers: auth })
    ).json()) as {
      secret: string;
    }
  ).secret;
  await api.patch(`/api/v1/workspaces/${ws}/widget`, {
    headers: auth,
    data: { identityMode: 'optional' },
  });

  const email = `nav-${Date.now().toString(36)}@customer.example`;
  // What the company's backend does on every page render: a fresh expiring signature.
  const signedUrl = (offset: number) => {
    const expires = Math.floor(Date.now() / 1000) + 3_600 + offset;
    const signature = createHmac('sha256', secret)
      .update(`${email}|${String(expires)}`)
      .digest('hex');
    return `${demoUrl(key)}&email=${encodeURIComponent(email)}&expires=${String(expires)}&signature=${signature}`;
  };

  const host = await (await browser.newContext()).newPage();
  const widget = host.locator('resolve-chat-widget');
  const first = `Where is order 9921 (${Date.now().toString(36)})`;
  await host.goto(signedUrl(0));
  await widget.getByRole('button', { name: 'Open support chat' }).click();
  await widget.getByRole('textbox', { name: 'How can we help?' }).fill(first);
  await widget.getByRole('button', { name: 'Send' }).click();
  await expect(widget.getByRole('log', { name: 'Acme help' })).toContainText(first);

  // Two more page views, each with a newly minted signature: the conversation stays.
  for (const offset of [7, 13]) {
    await host.goto(signedUrl(offset));
    await widget.getByRole('button', { name: 'Open support chat' }).click();
    await expect(widget.getByRole('log', { name: 'Acme help' })).toContainText(first);
  }
  await widget.getByRole('textbox', { name: 'Message' }).fill('Still waiting');
  await widget.getByRole('button', { name: 'Send' }).click();
  await expect(widget.getByRole('log', { name: 'Acme help' })).toContainText('Still waiting');

  // Exactly one ticket for that customer.
  const list = await api.get(`/api/v1/workspaces/${ws}/tickets`, {
    headers: auth,
    params: { customerEmail: email },
  });
  const tickets = ((await list.json()) as { tickets: { id: string }[] }).tickets;
  expect(tickets).toHaveLength(1);
  await api.dispose();
});
