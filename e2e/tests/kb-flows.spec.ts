import { type Page } from '@playwright/test';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { freshPreferences } from './support/app.js';
import { createAccount, randomIp, signIn } from './support/identity.js';
import { addMember, bearer, createTicket, type Desk, openDesk } from './support/ticketing.js';
import { enableAi } from './support/ai-seed.js';
import { REFUND_ARTICLE, publishRefundArticle } from './support/kb.js';

// Phase 4 web: the knowledge base UI against the real API (local embeddings in e2e).

const ARTICLE = REFUND_ARTICLE;

function documentId(page: Page): string {
  const id = /\/knowledge\/([a-f0-9]{24})/.exec(page.url())?.[1];
  expect(id, 'document id in the URL').toBeTruthy();
  return id ?? '';
}

async function waitSearchable(page: Page): Promise<void> {
  await expect(page.getByTestId('kb-doc-index')).toHaveText(/Searchable/, { timeout: 120_000 });
}

test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
});

test('write, publish, index live, search and open the cited passage; edit conflict', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const owner = await createAccount({ workspaceName: 'KB Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);
  await page.goto('/knowledge');
  await page.getByTestId('kb-new').click();
  await page.getByTestId('kb-title').fill('Refund policy');
  await page.getByTestId('kb-body').fill(`${ARTICLE}\n\n<script>window.pwned = 1</script>`);

  await test.step('the unsaved preview is the server sanitiser render', async () => {
    await page.getByTestId('kb-preview-tab').click();
    await expect(page.getByTestId('kb-preview-note')).toBeVisible();
    await expect(page.getByTestId('kb-preview').locator('h2').first()).toHaveText('Refund window');
    await expect(page.getByTestId('kb-preview').locator('script')).toHaveCount(0);
    await page.getByRole('button', { name: 'Write (Markdown)' }).click();
    await page.getByTestId('kb-body').fill(ARTICLE);
  });

  await page.getByTestId('kb-save').click();
  await expect(page.getByTestId('kb-doc-title')).toHaveText('Refund policy');
  await expect(page.getByTestId('kb-doc-status')).toHaveText('Draft');
  // The render is the API's sanitised HTML.
  await expect(page.getByTestId('kb-body-render').locator('h2').first()).toHaveText(
    'Refund window',
  );

  await page.getByTestId('kb-publish').click();
  await expect(page.getByTestId('kb-doc-status')).toHaveText('Published');
  await waitSearchable(page);
  const id = documentId(page);

  await test.step('content search finds the passage; it opens on the article', async () => {
    await page.goto('/knowledge');
    await page.getByTestId('kb-search').fill('can I get my money back for an annual plan');
    await page.getByTestId('kb-search').press('Enter');
    const results = page.getByTestId('kb-results');
    await expect(results).toContainText('Refund policy');
    await results.getByRole('link', { name: 'Refund policy' }).first().click();
    await expect(page.getByTestId('kb-cited')).toContainText('14 days');
  });

  await test.step('the search debugger explains the ranking', async () => {
    await page.goto('/knowledge/debug');
    await page.getByTestId('kb-debug-q').fill('refund annual plan');
    await page.getByTestId('kb-debug-run').click();
    await expect(page.getByTestId('kb-debug-table')).toContainText('Refund policy');
    await expect(page.getByTestId('kb-debug-summary')).toContainText('candidates');
  });

  await test.step('someone else saves first: the editor keeps my text and resolves on request', async () => {
    await page.goto(`/knowledge/${id}`);
    await page.getByTestId('kb-edit').click();
    await page.getByTestId('kb-body').fill(`${ARTICLE}\n\nMine: refunds take 5 business days.`);
    const doc = (await (
      await desk.api.get(`/api/v1/workspaces/${desk.workspaceId}/kb/documents/${id}`, {
        headers: bearer(desk),
      })
    ).json()) as { version: number };
    const theirs = await desk.api.patch(
      `/api/v1/workspaces/${desk.workspaceId}/kb/documents/${id}`,
      {
        headers: bearer(desk),
        data: { version: doc.version, title: 'Refund policy (theirs)' },
      },
    );
    expect(theirs.status(), await theirs.text()).toBe(200);
    await page.getByTestId('kb-save').click();
    await expect(page.getByTestId('kb-conflict')).toBeVisible();
    await page.getByTestId('kb-conflict-overwrite').click();
    await expect(page.getByTestId('kb-body-render')).toContainText(
      'Mine: refunds take 5 business days.',
    );
    await expect(page.getByTestId('kb-versions')).toContainText('v3');
  });
  await desk.api.dispose();
});

test('upload: limits are explained, the file indexes live, agents read only', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const owner = await createAccount({ workspaceName: 'KB Upload Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);
  await page.goto('/knowledge');
  await page.getByTestId('kb-upload-toggle').click();
  const input = page.getByTestId('kb-upload-file');

  await input.setInputFiles({
    name: 'tool.exe',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('MZ'),
  });
  await page.getByTestId('kb-upload-submit').click();
  await expect(page.getByTestId('kb-upload-error')).toContainText('Markdown, text, HTML or PDF');

  await input.setInputFiles({
    name: 'big.md',
    mimeType: 'text/markdown',
    buffer: Buffer.alloc(2 * 1024 * 1024 + 10, 'a'),
  });
  await page.getByTestId('kb-upload-submit').click();
  await expect(page.getByTestId('kb-upload-error')).toContainText('the limit is 2.0 MB');

  await input.setInputFiles({
    name: 'shipping.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(
      '# Shipping\n\nOrders ship within 2 business days from our Berlin warehouse.',
    ),
  });
  await page.getByLabel('Publish now (the AI may cite it)').check();
  await page.getByTestId('kb-upload-submit').click();
  const row = page.locator(
    '[data-testid="kb-doc-row"][data-title="shipping"], [data-testid="kb-doc-row"][data-title="Shipping"]',
  );
  await expect(row.first()).toBeVisible();
  await expect(row.first().getByTestId('kb-index-state')).toHaveText(/Searchable/, {
    timeout: 120_000,
  });

  const agent = await addMember(desk, 'agent', 'Kim Agent');
  const ctx = await browser.newContext({ extraHTTPHeaders: { 'X-Forwarded-For': randomIp() } });
  const agentPage = await ctx.newPage();
  await signIn(agentPage, agent);
  await agentPage.goto('/knowledge');
  await expect(agentPage.getByTestId('kb-doc-row').first()).toBeVisible();
  await expect(agentPage.getByTestId('kb-new')).toHaveCount(0);
  await expect(agentPage.getByTestId('kb-upload-toggle')).toHaveCount(0);
  await agentPage.goto('/knowledge/new');
  await expect(agentPage.getByTestId('no-access')).toBeVisible();
  await ctx.close();
  await desk.api.dispose();
});

test('an AI citation opens the cited passage of the article', async ({ page }) => {
  test.setTimeout(240_000);
  const owner = await createAccount({ workspaceName: 'KB Citation Desk' });
  const desk: Desk = await openDesk(owner);
  await publishRefundArticle(desk);
  await enableAi(desk);
  const ticket = await createTicket(desk, {
    subject: 'Refund?',
    text: 'I bought the annual plan last week. Can I get a full refund of the annual plan?',
  });
  await signIn(page, owner);
  await page.goto(`/tickets/${ticket.id}`);
  await page.getByTestId('ai-generate').click();
  await page.getByTestId('ai-cite').first().click({ timeout: 30_000 });
  await page.getByRole('link', { name: /Open the article/ }).click();
  await expect(page.getByTestId('kb-doc-title')).toHaveText('Refund policy');
  await expect(page.getByTestId('kb-cited')).toBeVisible();
  await desk.api.dispose();
});
