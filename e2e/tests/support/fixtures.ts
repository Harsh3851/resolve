import { type Page, test as base } from '@playwright/test';
import { type TestAccount, createAccount, randomIp, signIn } from './identity.js';

interface Fixtures {
  /** Signed-in page: the worker's verified owner account, session cookies in this context. */
  page: Page;
}

interface WorkerFixtures {
  /** One verified owner (and workspace) per worker, shared by its read-only shell tests. */
  account: TestAccount;
}

/** Every test gets its own simulated client address (see identity.randomIp). */
export const anonymousTest = base.extend({
  // eslint-disable-next-line no-empty-pattern -- Playwright fixtures must destructure.
  extraHTTPHeaders: async ({}, use) => {
    await use({ 'X-Forwarded-For': randomIp() });
  },
});

/** Tests that run inside the app shell: already signed in when the test starts. */
export const test = anonymousTest.extend<Fixtures, WorkerFixtures>({
  account: [
    // eslint-disable-next-line no-empty-pattern -- Playwright fixtures must destructure.
    async ({}, use) => {
      await use(await createAccount());
    },
    { scope: 'worker' },
  ],
  page: async ({ page, account }, use) => {
    await signIn(page, account);
    await use(page);
  },
});

export { expect } from '@playwright/test';
