import AxeBuilder from '@axe-core/playwright';
import { type Browser, type Locator, type Page, expect, test } from '@playwright/test';
import { enableAi } from '../tests/support/ai-seed.js';
import { createAccount, signIn, type TestAccount } from '../tests/support/identity.js';
import { publishRefundArticle } from '../tests/support/kb.js';
import { type Desk, bearer, openDesk } from '../tests/support/ticketing.js';

// AI-first widget chat with human handover (ADR-0019), end to end on the real API: the visitor
// on a third-party page, the AI answer replayed from fixtures/ai-replay-widget (grounded in the
// published refund article and judged supported), and the team in the dashboard. This is the
// demo story: answered and resolved by AI; handed over on request with a snackbar and the AI
// summary card, then answered by a person; and a teammate taking over a live AI chat.

const DEMO_URL = process.env['E2E_DEMO_URL'] ?? 'http://127.0.0.1:4320';
const REFUND_QUESTION = 'How long do I have to get a refund on my annual plan?';
/** The AI answer runs as a job (embedding, replayed model, judge): give it time on a busy box. */
const AI_TIMEOUT = 60_000;

interface Setup {
  owner: TestAccount;
  desk: Desk;
  key: string;
}

let setup: Setup;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  const owner = await createAccount({ displayName: 'Meera Owner', workspaceName: 'Acme help' });
  const desk = await openDesk(owner);
  await enableAi(desk);
  await publishRefundArticle(desk);
  const url = `/api/v1/workspaces/${desk.workspaceId}/widget`;
  const current = await desk.api.get(url, { headers: bearer(desk) });
  expect(current.status(), await current.text()).toBe(200);
  const version = ((await current.json()) as { aiAnswers: { currentConfirmationVersion: string } })
    .aiAnswers.currentConfirmationVersion;

  // Without the confirmation version the API refuses to switch AI answers on.
  const refused = await desk.api.patch(url, {
    headers: bearer(desk),
    data: {
      enabled: true,
      allowedOrigins: [new URL(DEMO_URL).origin],
      aiAnswers: { enabled: true },
    },
  });
  expect(refused.status()).toBeGreaterThanOrEqual(400);

  const res = await desk.api.patch(url, {
    headers: bearer(desk),
    data: {
      enabled: true,
      allowedOrigins: [new URL(DEMO_URL).origin],
      title: 'Acme help',
      accentColor: '#0f766e',
      aiAnswers: { enabled: true, confirmationVersion: version, assistantName: 'Asha' },
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  const settings = (await res.json()) as {
    publicKey: string;
    aiAnswers: { enabled: boolean };
    aiAnswersAvailability: { available: boolean; blockedBy: string[] };
  };
  expect(settings.aiAnswersAvailability).toEqual({ available: true, blockedBy: [] });
  expect(settings.aiAnswers.enabled).toBe(true);
  setup = { owner, desk, key: settings.publicKey };
});

test.afterAll(async () => {
  await setup.desk.api.dispose();
});

const demoUrl = (key: string) =>
  `${DEMO_URL}/?key=${encodeURIComponent(key)}&api=${encodeURIComponent(process.env['E2E_API_URL'] ?? '')}&e2e=1`;

async function visitor(browser: Browser): Promise<{ page: Page; widget: Locator; log: Locator }> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(demoUrl(setup.key));
  const widget = page.locator('resolve-chat-widget');
  await widget.getByRole('button', { name: 'Open support chat' }).click();
  return { page, widget, log: widget.getByRole('log', { name: 'Acme help' }) };
}

async function ask(widget: Locator, text: string): Promise<void> {
  await widget.getByRole('textbox', { name: 'How can we help?' }).fill(text);
  await widget.getByRole('button', { name: 'Send' }).click();
}

async function dashboard(browser: Browser, path: string, width?: number): Promise<Page> {
  const page = await (
    await browser.newContext({
      baseURL: test.info().project.use.baseURL,
      ...(width ? { viewport: { width, height: 900 } } : {}),
    })
  ).newPage();
  await signIn(page, setup.owner);
  await page.goto(path);
  return page;
}

test('a covered question gets a grounded AI answer with its source; "Yes" resolves it', async ({
  browser,
}) => {
  const { widget, log } = await visitor(browser);
  await expect(widget.getByTestId('subtitle')).toHaveText('Asha · answers from our help centre');
  const question = `${REFUND_QUESTION} (${Date.now().toString(36)})`;
  await ask(widget, question);

  const answer = widget.getByRole('article', { name: 'Answer from AI assistant' });
  await expect(answer).toContainText('within 14 days of the first payment', {
    timeout: AI_TIMEOUT,
  });
  await expect(log.locator('.sys[data-kind="intro"]')).toContainText(
    "You're chatting with Asha, an AI assistant.",
  );
  await expect(answer.getByRole('button', { name: 'Refund policy' })).toBeVisible();
  await expect(widget.getByRole('button', { name: 'Talk to a person', exact: true })).toBeVisible();

  await widget.getByRole('button', { name: 'Yes, thanks' }).click();
  await expect(log.locator('.sys[data-kind="resolved"]')).toContainText('Glad that helped');

  const desk = await dashboard(browser, '/inbox?ai=resolved&status=all');
  const row = desk.getByTestId('ticket-row').filter({ hasText: question.slice(0, 40) });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row.getByTestId('ai-chat-badge')).toContainText('Resolved by AI');
});

test('asking for a person hands over: snackbar, summary card, and a human reply reaches the widget', async ({
  browser,
}) => {
  // The team is watching the inbox when the handover happens.
  const desk = await dashboard(browser, '/inbox');
  await expect(desk.getByTestId('inbox-heading')).toBeVisible();
  const { widget, log } = await visitor(browser);
  const question = `I want to talk to a person about my refund (${Date.now().toString(36)})`;
  await ask(widget, question);

  await test.step('the widget switches to the team, with no AI answer', async () => {
    await expect(log.locator('.sys[data-kind="handover"]')).toContainText(
      'connecting you with our support team',
      { timeout: AI_TIMEOUT },
    );
    await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
    await expect(widget.getByRole('article', { name: 'Answer from AI assistant' })).toHaveCount(0);
    await expect(widget.getByTestId('follow-up')).toContainText('Want a reply by email too?');
  });

  await test.step('the dashboard announces it; "Open" shows the AI summary card', async () => {
    // Since the notification centre (ADR-0024) a handover on another page is announced from the
    // member's feed: same title and reason, and the action is the centre's "Open".
    const toast = desk.getByTestId('toast').filter({ hasText: 'handed over by AI' });
    await expect(toast).toBeVisible({ timeout: 20_000 });
    await expect(toast).toContainText('Customer asked for a person');
    await toast.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(desk.getByTestId('ticket-subject')).toContainText(question.slice(0, 40));
    await expect(desk.getByTestId('ai-chat-badge').first()).toContainText('AI handover');
    const card = desk.getByTestId('ai-chat-card');
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card.getByTestId('ai-chat-headline')).toContainText(
      'AI handover · Customer asked for a person',
    );
    await expect(card).toContainText('Anonymous visitor');
    await desk.screenshot({ path: test.info().outputPath('dashboard-ai-handover.png') });
  });

  await test.step('until a person has it, the chat is listed in "AI handovers"', async () => {
    const view = await dashboard(browser, '/inbox?ai=handed_over');
    await expect(
      view.getByTestId('ticket-row').filter({ hasText: question.slice(0, 40) }),
    ).toHaveCount(1, { timeout: 20_000 });
    await view.context().close();
  });

  await test.step('the agent replies; the widget shows it without an AI label', async () => {
    const reply = `Hi, this is Meera. I am checking your refund now (${Date.now().toString(36)})`;
    await desk.getByTestId('composer-text').fill(reply);
    await desk.getByTestId('composer-send').click();
    await expect(log.locator('.msg.agent').filter({ hasText: reply })).toBeVisible({
      timeout: 20_000,
    });
    await expect(log.locator('.msg.agent').filter({ hasText: reply })).not.toContainText('AI');
  });

  await test.step('once a person answered, it leaves "AI handovers" (needs a person)', async () => {
    const view = await dashboard(browser, '/inbox?ai=handed_over');
    await expect(view.locator('section.content')).toHaveAttribute('aria-busy', 'false', {
      timeout: 20_000,
    });
    await expect(
      view.getByTestId('ticket-row').filter({ hasText: question.slice(0, 40) }),
    ).toHaveCount(0);
    await view.context().close();
  });
});

/** Serious or critical axe findings and sideways scrolling on a dashboard page. */
async function audit(page: Page): Promise<{ hscroll: number; axe: string[] }> {
  const hscroll = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  const results = await new AxeBuilder({ page }).analyze();
  const axe = results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join('; ')}`);
  return { hscroll, axe };
}

for (const width of [375, 768, 1280]) {
  test(`the AI views, the summary card and AI answers settings work at ${String(width)} px`, async ({
    browser,
  }) => {
    // The handed-over chat already has a human reply, so it is in the default list but no
    // longer in "AI handovers" (needs a person); that view is audited as it stands.
    const page = await dashboard(browser, '/inbox', width);
    const row = page
      .getByTestId('ticket-row')
      .filter({ hasText: 'talk to a person about my refund' });
    await expect(row.first()).toBeVisible({ timeout: 20_000 });
    await expect(row.first().getByTestId('ai-chat-badge')).toContainText('AI handover');
    expect(await audit(page)).toEqual({ hscroll: 0, axe: [] });

    await page.goto('/inbox?ai=handed_over');
    await expect(page.locator('section.content')).toHaveAttribute('aria-busy', 'false', {
      timeout: 20_000,
    });
    expect(await audit(page)).toEqual({ hscroll: 0, axe: [] });

    await page.goto('/inbox?ai=resolved&status=all');
    await expect(page.getByTestId('ticket-row').first()).toBeVisible({ timeout: 20_000 });
    expect(await audit(page)).toEqual({ hscroll: 0, axe: [] });

    await page.goto('/inbox');
    await row.first().getByRole('link').first().click();
    await expect(page.getByTestId('ai-chat-card')).toBeVisible({ timeout: 20_000 });
    expect(await audit(page)).toEqual({ hscroll: 0, axe: [] });

    await page.goto('/settings/widget');
    await expect(page.getByTestId('widget-ai')).toBeVisible({ timeout: 20_000 });
    expect(await audit(page)).toEqual({ hscroll: 0, axe: [] });
    if (width !== 1280)
      await page
        .getByTestId('widget-ai')
        .screenshot({ path: test.info().outputPath(`settings-ai-answers-${String(width)}.png`) });

    await page.goto('/settings/ai');
    await expect(page.getByTestId('ai-answers-status')).toContainText('AI answers in chat: On', {
      timeout: 20_000,
    });
    expect(await audit(page)).toEqual({ hscroll: 0, axe: [] });
    if (width !== 1280)
      await page
        .getByTestId('ai-status')
        .screenshot({ path: test.info().outputPath(`settings-ai-status-${String(width)}.png`) });
    await page.context().close();
  });
}

test('a teammate takes over a live AI chat; the visitor sees that a person joined', async ({
  browser,
}) => {
  const { widget, log } = await visitor(browser);
  const question = `${REFUND_QUESTION} Asking for a friend (${Date.now().toString(36)})`;
  await ask(widget, question);
  await expect(widget.getByRole('article', { name: 'Answer from AI assistant' })).toBeVisible({
    timeout: AI_TIMEOUT,
  });

  // Hidden from the default inbox while the AI answers; listed under "AI handling".
  const desk = await dashboard(browser, '/inbox?ai=active&status=all');
  const row = desk.getByTestId('ticket-row').filter({ hasText: question.slice(0, 40) });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row.getByTestId('ai-chat-badge')).toContainText('AI handling');
  await row.getByRole('link').click();

  const card = desk.getByTestId('ai-chat-card');
  await expect(card.getByTestId('ai-chat-headline')).toHaveText(
    'The AI assistant is answering this chat',
    { timeout: 20_000 },
  );
  await expect(card.getByTestId('ai-chat-turns')).toContainText('Refund policy');
  // Articles are listed once each, even when retrieval returned several passages of one.
  const shown = card.getByTestId('ai-chat-turns').locator('.articles').first();
  await expect(shown.getByRole('link', { name: 'Refund policy' })).toHaveCount(1);
  await card.getByTestId('ai-take-over').click();
  await expect(card.getByTestId('ai-chat-headline')).toContainText('A teammate took over', {
    timeout: 20_000,
  });
  // The person who took over gets one confirmation, not a "handed over by AI" snackbar.
  await expect(
    desk.getByTestId('toast').filter({ hasText: 'You have this chat now' }),
  ).toBeVisible();
  await desk.waitForTimeout(3_000);
  await expect(desk.getByTestId('toast').filter({ hasText: 'handed over by AI' })).toHaveCount(0);

  await expect(log.locator('.sys[data-kind="takeover"]')).toContainText(
    'A member of our support team has joined.',
    { timeout: 20_000 },
  );
  await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
  await expect(widget.getByRole('button', { name: 'Talk to a person', exact: true })).toBeHidden();

  // "AI handovers" means "needs a person": a chat a teammate took over is not listed there.
  await desk.goto('/inbox?ai=handed_over');
  await expect(desk.locator('section.content')).toHaveAttribute('aria-busy', 'false', {
    timeout: 20_000,
  });
  await expect(
    desk.getByTestId('ticket-row').filter({ hasText: question.slice(0, 40) }),
  ).toHaveCount(0);
});

test('Settings > Chat widget shows AI answers on, with availability and the preview', async ({
  browser,
}) => {
  const page = await dashboard(browser, '/settings/widget');
  const section = page.getByTestId('widget-ai');
  await expect(section.getByTestId('ai-answers-state')).toHaveText('On');
  await expect(section.getByTestId('ai-answers-blocked')).toHaveCount(0);
  await expect(section.getByTestId('ai-assistant-name')).toHaveValue('Asha');
  await expect(section.getByTestId('ai-preview')).toContainText('Asha (AI)');
  await section.getByRole('button', { name: 'Handover' }).click();
  await expect(section.getByTestId('ai-preview')).toContainText('Support team');

  // A save round-trips (max replies 2) and the form keeps the server's value.
  await section.getByTestId('ai-max-turns').selectOption('2');
  await section.getByTestId('ai-answers-save').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'AI answers saved' })).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('widget-ai').getByTestId('ai-max-turns')).toHaveValue('2');
  await page
    .getByTestId('widget-ai')
    .screenshot({ path: test.info().outputPath('settings-ai-answers.png') });

  await test.step('saving another section keeps unsaved AI answers edits, and back', async () => {
    const name = page.getByTestId('widget-ai').getByTestId('ai-assistant-name');
    await name.fill('Zed helper');
    await page.getByTestId('widget-origin-input').fill('https://shop.example.com');
    await page.getByTestId('widget-origin-input').press('Enter');
    await expect(
      page.getByTestId('toast').filter({ hasText: 'shop.example.com allowed' }),
    ).toBeVisible();
    await expect(name).toHaveValue('Zed helper');

    await page.getByTestId('widget-title').fill('Unsaved title');
    await page.getByTestId('widget-ai').getByTestId('ai-answers-save').click();
    await expect(
      page.getByTestId('toast').filter({ hasText: 'AI answers saved' }).last(),
    ).toBeVisible();
    await expect(page.getByTestId('widget-title')).toHaveValue('Unsaved title');
    await expect(name).toHaveValue('Zed helper');
  });
});

test('Settings > AI shows AI answers on and warns before AI or masking is turned off', async ({
  browser,
}) => {
  const page = await dashboard(browser, '/settings/ai', 375);
  const line = page.getByTestId('ai-answers-status');
  await expect(line).toHaveText(/AI answers in chat:\s+On\s+\(configure in Chat widget\)/, {
    timeout: 20_000,
  });

  await page.getByRole('button', { name: 'Turn AI off' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Turn AI off?' });
  await expect(dialog).toContainText('AI answers in the chat widget stop too');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  await page.getByTestId('ai-redaction').uncheck();
  const masking = page.getByRole('alertdialog', { name: 'Send personal data to AI providers?' });
  await expect(masking).toContainText('the next visitor message in a chat the AI is answering');
  await masking.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('ai-redaction')).toBeChecked();
  await expect(line).toContainText('On');

  await line.getByRole('link', { name: 'configure in Chat widget' }).click();
  await expect(page).toHaveURL(/\/settings\/widget#w-ai$/);
  await expect(page.getByTestId('widget-ai').getByTestId('ai-answers-state')).toHaveText('On');
  await page.context().close();
});

test('Analytics shows the AI chat answers card from the real rollup at 375, 768 and 1280 px', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // Recount today (the workspace reports in UTC) so the chats of this run are in the rollup.
  const today = new Date().toISOString().slice(0, 10);
  const res = await setup.desk.api.post(
    `/api/v1/workspaces/${setup.desk.workspaceId}/analytics/rebuild`,
    { headers: bearer(setup.desk), data: { from: today, to: today } },
  );
  expect(res.status(), await res.text()).toBeLessThan(300);

  const page = await dashboard(browser, '/analytics');
  const card = page.getByTestId('ai-chat-analytics');
  await expect(async () => {
    await page.reload();
    await expect(card.getByTestId('ai-rate-confirmed')).toHaveText(/^\s*\d+%\s*$/, {
      timeout: 3_000,
    });
  }).toPass({ timeout: 90_000 });
  await expect(card.getByTestId('ai-rate-handover')).toHaveText(/^\s*\d+%\s*$/);
  await expect(card.getByTestId('ai-reasons')).toContainText('Customer asked for a person');
  await expect(card.getByTestId('ai-chat-analytics-explain')).toContainText(
    'assumed resolutions are never added to the AI resolution rate',
  );

  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(card).toBeVisible();
    expect(await audit(page)).toEqual({ hscroll: 0, axe: [] });
    if (width !== 1280)
      await card.screenshot({
        path: test.info().outputPath(`analytics-ai-chat-${String(width)}.png`),
      });
  }
  await page.context().close();
});
