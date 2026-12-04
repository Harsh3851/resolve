import { expect, request as playwrightRequest, type Page } from '@playwright/test';
import { accessToken, createAccount, randomIp } from '../../tests/support/identity.js';

/** The widget suite's API and the third-party demo host (playwright.widget.config.ts). */
export const API_URL = process.env['E2E_API_URL'] ?? 'http://127.0.0.1:3310';
export const DEMO_URL = process.env['E2E_DEMO_URL'] ?? 'http://127.0.0.1:4320';

/** A new workspace with the widget on for `origin`; returns its publishable key and owner. */
export async function enableWidget(
  origin: string,
  workspaceName = 'Widget Desk',
): Promise<{
  key: string;
  owner: Awaited<ReturnType<typeof createAccount>>;
}> {
  const owner = await createAccount({ displayName: 'Wren Owner', workspaceName });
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

/** The demo host page with the widget for `key` (open shadow root for the tests). */
export const demoUrl = (key: string) =>
  `${DEMO_URL}/?key=${encodeURIComponent(key)}&api=${encodeURIComponent(API_URL)}&e2e=1`;

/** Console errors and uncaught exceptions on the page, collected as they happen. */
export function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}
