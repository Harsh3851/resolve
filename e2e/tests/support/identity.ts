import {
  type APIRequestContext,
  type Page,
  expect,
  request as playwrightRequest,
  test,
} from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { markVerifiedInTestDatabase, waitForAccountInTestDatabase } from './test-database.js';
import { fileURLToPath } from 'node:url';

/** Where the e2e API writes mail (playwright.config.ts sets MAIL_OUTBOX_PATH to the same file). */
export const MAIL_OUTBOX =
  process.env['E2E_MAIL_OUTBOX'] ??
  fileURLToPath(new URL('../../../.data/e2e-mail-outbox.jsonl', import.meta.url));

export const API_URL = process.env['E2E_API_URL'] ?? 'http://127.0.0.1:3210';
export const PASSWORD = 'Correct-horse-battery-42';

/**
 * Production-image runs (CI compose smoke, E2E_EXTERNAL=1) cannot create accounts: the API only
 * answers its edge proxy (ADR-0016), and confirming an account needs the dev mail outbox or the
 * test database, neither of which the shipped stack has. Tests that need an account skip there
 * with this reason; the dev-servers e2e job runs them against the same code.
 */
export const NEEDS_ACCOUNT_SKIP_REASON =
  'needs a confirmed account (dev mail outbox or test database); runs in the dev-servers e2e job';
export const ACCOUNTS_UNAVAILABLE = process.env['E2E_EXTERNAL'] === '1';

export interface TestAccount {
  readonly email: string;
  readonly password: string;
  readonly displayName: string;
  readonly workspaceName: string;
}

/** A random documentation-range client address, so per-IP auth limits do not couple tests. */
export function randomIp(): string {
  const n = () => Math.floor(Math.random() * 250) + 1;
  return `10.${n()}.${n()}.${n()}`;
}

export function uniqueEmail(label: string): string {
  return `e2e-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

interface OutboxMessage {
  readonly tag: string;
  readonly to: string;
  readonly text: string;
}

/** Waits for the newest mail of `tag` to `to` and returns the `#token=` from its link. */
export async function mailToken(to: string, tag: string, after = 0): Promise<string> {
  test.skip(ACCOUNTS_UNAVAILABLE, NEEDS_ACCOUNT_SKIP_REASON);
  const found = { token: '' };
  await expect
    .poll(
      async () => {
        let raw = '';
        try {
          raw = await readFile(MAIL_OUTBOX, 'utf8');
        } catch {
          return null;
        }
        const messages = raw
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as OutboxMessage & { at: string })
          .filter((m) => m.to === to && m.tag === tag && Date.parse(m.at) >= after);
        const last = messages.at(-1);
        const match = last ? /#token=([A-Za-z0-9_-]{43})/.exec(last.text) : null;
        found.token = match?.[1] ?? '';
        return found.token || null;
      },
      { message: `waiting for a ${tag} email to ${to}`, timeout: 15_000 },
    )
    .not.toBeNull();
  return found.token;
}

export async function apiContext(): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    baseURL: API_URL,
    extraHTTPHeaders: { 'X-Forwarded-For': randomIp() },
  });
}

/**
 * Signs up through the API, waits until the account is written, confirms the email (unless
 * `verified: false`) and returns the account.
 */
export async function createAccount(
  overrides: Partial<TestAccount> & { verified?: boolean } = {},
): Promise<TestAccount> {
  test.skip(ACCOUNTS_UNAVAILABLE, NEEDS_ACCOUNT_SKIP_REASON);
  const account: TestAccount = {
    email: overrides.email ?? uniqueEmail('owner'),
    password: overrides.password ?? PASSWORD,
    displayName: overrides.displayName ?? 'Avery Owner',
    workspaceName: overrides.workspaceName ?? 'Northwind Support',
  };
  const api = await apiContext();
  try {
    const since = Date.now() - 1000;
    const res = await api.post('/api/v1/auth/signup', { data: account });
    expect(res.status(), await res.text()).toBe(202);
    // The 202 comes before the account exists (the sign-up is written in the background so the
    // answer discloses nothing): wait for it, or the caller's first sign-in can answer 401.
    const written = await waitForAccountInTestDatabase(account.email);
    if (overrides.verified === false) {
      // No test database: the verification mail is sent only after the account is written.
      if (!written) await mailToken(account.email, 'verify_email', since);
    } else if (!(written && (await markVerifiedInTestDatabase(account.email)))) {
      // No test database (for example a dev stack on another schema): use the emailed link.
      const token = await mailToken(account.email, 'verify_email', since);
      const verified = await api.post('/api/v1/auth/email/verify', { data: { token } });
      expect(verified.status(), await verified.text()).toBe(204);
    }
  } finally {
    await api.dispose();
  }
  return account;
}

/**
 * Signs in inside the page's browser context (the refresh and CSRF cookies land in its jar),
 * so the app restores the session through /auth/refresh on the next navigation.
 */
export async function signIn(page: Page, account: TestAccount): Promise<void> {
  const res = await page.request.post('/api/v1/auth/login', {
    data: { email: account.email, password: account.password },
  });
  expect(res.status(), await res.text()).toBe(200);
}

/** Bearer token for direct API setup calls (role changes, invites) outside the UI. */
export async function accessToken(api: APIRequestContext, account: TestAccount): Promise<string> {
  const res = await api.post('/api/v1/auth/login', {
    data: { email: account.email, password: account.password },
  });
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}
