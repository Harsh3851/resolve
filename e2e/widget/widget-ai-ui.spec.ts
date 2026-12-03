import AxeBuilder from '@axe-core/playwright';
import { type Locator, type Page, type Route, expect, test } from '@playwright/test';
import {
  COPY,
  type LiveStream,
  MOCK_API,
  MOCK_KEY,
  type MockState,
  agentReply,
  handOver,
  initialState,
  mockVisitorApi,
  takeOver,
} from './support/mock-visitor-api.js';

// AI-first widget chat (ADR-0019), UI states and failure paths against a contract-shaped mock
// of the visitor API (support/mock-visitor-api.ts). Only the demo host page is real here.

const DEMO_URL = process.env['E2E_DEMO_URL'] ?? 'http://127.0.0.1:4320';
const demoUrl = `${DEMO_URL}/?key=${encodeURIComponent(MOCK_KEY)}&api=${encodeURIComponent(MOCK_API)}&e2e=1`;

interface Opened {
  page: Page;
  state: MockState;
  live: LiveStream;
  widget: Locator;
  log: Locator;
  errors: string[];
}

async function open(page: Page, over: Partial<MockState> = {}): Promise<Opened> {
  const state = initialState(over);
  const live = await mockVisitorApi(page, state);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    // The mock answers some calls with 4xx/5xx on purpose; the browser logs those as errors.
    if (m.type() === 'error' && !m.text().includes('Failed to load resource'))
      errors.push(m.text());
  });
  await page.goto(demoUrl);
  const widget = page.locator('resolve-chat-widget');
  await widget.getByRole('button', { name: 'Open support chat' }).click();
  return { page, state, live, widget, log: widget.getByRole('log', { name: 'Acme help' }), errors };
}

/**
 * Elements of the widget that stick out of the viewport or scroll sideways. The panel is a
 * fixed element inside a shadow root, so the document's scrollWidth cannot see it.
 */
async function panelOverflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const root = document.querySelector('resolve-chat-widget')?.shadowRoot;
    if (!root) return ['no shadow root'];
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
      // Hidden parts and visually hidden screen-reader text (1 px, clipped by design).
      if (el.closest('[hidden]') || el.closest('.sr')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.right > vw + 0.5 || r.left < -0.5)
        out.push(
          `${el.tagName}.${el.className} ${String(Math.round(r.left))}..${String(Math.round(r.right))}`,
        );
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible')
        out.push(`scrolls ${el.tagName}.${el.className}`);
    }
    return out;
  });
}

async function ask(o: Opened, text: string): Promise<void> {
  await o.widget.getByRole('textbox', { name: 'How can we help?' }).fill(text);
  await o.widget.getByRole('button', { name: 'Send' }).click();
  await expect(o.log).toContainText(text);
}

test('AI answer: disclosure, chip, citation into the article and back, "Yes" resolves', async ({
  page,
}) => {
  const o = await open(page);
  const { widget, log } = o;

  await test.step('pre-chat discloses the AI assistant before the first message', async () => {
    await expect(widget.getByTestId('subtitle')).toHaveText('Asha · answers from our help centre');
    await expect(widget.getByTestId('ai-notice')).toContainText('Asha, an AI assistant');
    await expect(
      widget.getByRole('button', { name: 'Talk to a person', exact: true }),
    ).toBeHidden();
  });

  await ask(o, 'How do I reset my password?');
  const answer = widget.getByRole('article', { name: 'Answer from AI assistant' });

  await test.step('the AI answer is labelled by the widget, with the intro above it', async () => {
    await expect(answer).toContainText('Settings > Security');
    await expect(answer.locator('.chip')).toHaveText('AI');
    await expect(answer.locator('.chip')).toHaveAttribute('aria-hidden', 'true');
    await expect(log.getByTestId('system-line').first()).toHaveText(COPY.intro);
    await expect(widget.getByTestId('subtitle')).toHaveText(
      'Asha (AI) · You can ask for a person any time',
    );
    await expect(
      widget.getByRole('button', { name: 'Talk to a person', exact: true }),
    ).toBeVisible();
  });

  await test.step('a source opens the in-widget article; Escape returns focus to it', async () => {
    const source = answer.getByRole('button', { name: 'Resetting your password' });
    await source.click();
    await expect(widget.getByRole('heading', { name: 'Resetting your password' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(answer).toBeVisible();
    await expect(source).toBeFocused();
  });

  await test.step('"Yes, thanks" resolves, the row goes, focus moves to the system line', async () => {
    const group = widget.getByRole('group', { name: 'Was this answer helpful?' });
    await expect(group).toContainText('Did this answer your question?');
    await group.getByRole('button', { name: 'Yes, thanks' }).click();
    await expect(group).toHaveCount(0);
    const resolved = log.locator('.sys[data-kind="resolved"]');
    await expect(resolved).toHaveText(COPY.resolved);
    await expect(resolved).toBeFocused();
    expect(o.state.calls.filter((c) => c.path === '/widget/feedback').map((c) => c.body)).toEqual([
      { messageId: o.state.messages.find((m) => m.author === 'ai')?.id, helpful: true },
    ]);
  });

  expect(o.errors).toEqual([]);
});

test('Talk to a person: handover is sticky, follow-up email validates and has a change limit', async ({
  page,
}) => {
  const o = await open(page);
  const { widget, log, state } = o;
  await ask(o, 'How do I reset my password?');
  await expect(widget.getByRole('article', { name: 'Answer from AI assistant' })).toBeVisible();

  await test.step('the header button hands over; the subtitle and controls switch', async () => {
    const talk = widget.getByRole('button', { name: 'Talk to a person', exact: true });
    await talk.click();
    const handover = log.locator('.sys[data-kind="handover"]');
    await expect(handover).toHaveText(COPY.handover);
    await expect(handover).toBeFocused();
    await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
    await expect(talk).toBeHidden();
    await expect(widget.getByRole('group', { name: 'Was this answer helpful?' })).toHaveCount(0);
  });

  const form = widget.getByTestId('follow-up');
  const email = form.getByRole('textbox', { name: 'Email' });
  await test.step('an invalid email is refused in place, without a request', async () => {
    await expect(form).toContainText('Want a reply by email too? (optional)');
    await expect(form).toContainText("We'll only use it for this conversation.");
    await email.fill('priya@');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form.getByRole('alert')).toContainText('Enter a valid email address');
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(email).toBeFocused();
    expect(state.calls.some((c) => c.path === '/widget/follow-up-email')).toBe(false);
  });

  await test.step('a server failure keeps the form and says so', async () => {
    state.fail.followUp = { status: 500 };
    await email.fill('priya@customer.example');
    await email.press('Enter');
    await expect(form.getByRole('alert')).toHaveText("Couldn't send that. Please try again.");
  });

  await test.step('saved, then changed until no changes are left', async () => {
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form).toContainText('Saved. A teammate can follow up at priya@customer.example.');
    state.conversation = state.conversation && {
      ...state.conversation,
      followUpEmailChangesLeft: 1,
    };
    await form.getByRole('button', { name: 'Change email' }).click();
    await expect(email).toBeFocused();
    await email.fill('priya.k@customer.example');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form).toContainText('priya.k@customer.example');
    await expect(form.getByRole('button', { name: 'Change email' })).toHaveCount(0);
  });

  await test.step('an agent reply arrives with no AI label; the AI never speaks again', async () => {
    agentReply(state, 'Hi, this is Ravi from Acme. I can help with that.');
    await expect(log).toContainText('Ravi from Acme', { timeout: 10_000 });
    await expect(log.locator('.msg.agent').last()).not.toContainText('AI');
    await expect(widget.getByRole('article', { name: 'Answer from AI assistant' })).toHaveCount(1);
  });
  expect(o.errors).toEqual([]);
});

test('failures: feedback and handover errors keep the controls usable; 409 resyncs', async ({
  page,
}) => {
  const o = await open(page);
  const { widget, log, state } = o;
  await ask(o, 'How do I reset my password?');
  const group = widget.getByRole('group', { name: 'Was this answer helpful?' });
  await expect(group).toBeVisible();

  await test.step('feedback 500: error text, buttons enabled again', async () => {
    state.fail.feedback = { status: 500 };
    await group.getByRole('button', { name: 'No, talk to a person' }).click();
    await expect(group.getByRole('status')).toHaveText("Couldn't send that. Please try again.");
    await expect(group.getByRole('button', { name: 'Yes, thanks' })).toBeEnabled();
  });

  await test.step('handover 500: the header button comes back with its label', async () => {
    state.fail.handover = { status: 500 };
    const talk = widget.getByRole('button', { name: 'Talk to a person', exact: true });
    await talk.click();
    await expect(widget.getByTestId('action-status')).toHaveText(
      "Couldn't send that. Please try again.",
    );
    await expect(talk).toBeEnabled();
  });

  await test.step('feedback 409 (the chat moved on): the row goes and the state is reloaded', async () => {
    // Meanwhile a teammate took over in the dashboard; the API refuses the stale feedback.
    state.fail.feedback = {
      status: 409,
      reason: 'FEEDBACK_NOT_ALLOWED',
      then: () => {
        takeOver(state);
      },
    };
    await group.getByRole('button', { name: 'Yes, thanks' }).click();
    await expect(group).toHaveCount(0);
    await expect(log.locator('.sys[data-kind="takeover"]')).toHaveText(COPY.takeover);
    await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
  });
  expect(o.errors).toEqual([]);
});

test('race: a handover pushed before a slow POST response keeps the chat with the team', async ({
  page,
}) => {
  // Regression for the review probe: the API hands over at once (rule gate), the stream
  // delivers the handover line and the human-mode frame, and only 2.5 s later does the POST
  // response arrive, still saying `ai`. The chat must stay with the team for good.
  await page.clock.install();
  const o = await open(page);
  const { widget, log, state } = o;
  await ask(o, 'How do I reset my password?');
  await expect(widget.getByRole('article', { name: 'Answer from AI assistant' })).toBeVisible();

  let staleDelivered = false;
  await page.route(`${MOCK_API}/**/widget/messages`, async (route: Route) => {
    if (route.request().method() !== 'POST' || !state.conversation) return route.fallback();
    const text = (route.request().postDataJSON() as { text: string }).text;
    const message = {
      id: 'e'.repeat(24),
      author: 'visitor' as const,
      text,
      attachments: [],
      createdAt: new Date().toISOString(),
    };
    state.messages.push(message);
    const stale = { ...state.conversation, mode: 'ai' as const };
    handOver(state, 'customer_requested');
    await new Promise((r) => setTimeout(r, 2_500));
    await route.fulfill({
      status: 201,
      headers: {
        'Access-Control-Allow-Origin': route.request().headers()['origin'] ?? '*',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ conversation: stale, message }),
    });
    staleDelivered = true;
  });
  await widget.locator('textarea').last().fill('agent se baat karni hai');
  await widget.getByRole('button', { name: 'Send' }).click();
  await expect(log.locator('.sys[data-kind="handover"]')).toBeVisible();
  await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
  // The stale POST response lands.
  await expect(log).toContainText('agent se baat karni hai', { timeout: 10_000 });
  await expect.poll(() => staleDelivered, { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(1_000);
  await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
  await expect(widget.getByRole('button', { name: 'Talk to a person', exact: true })).toBeHidden();
  await expect(widget.getByTestId('follow-up')).toBeVisible();
  await page.clock.fastForward(21_000);
  await expect(widget.getByTestId('ai-slow')).toBeHidden();
  await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
  expect(o.errors).toEqual([]);
});

test('the open stream delivers answers by message frame, without reconnecting', async ({
  page,
}) => {
  const o = await open(page);
  const { widget, live, log } = o;
  await ask(o, 'How do I reset my password?');
  await expect(widget.getByRole('article', { name: 'Answer from AI assistant' })).toBeVisible();
  // One long-lived connection carried everything (no reconnect `ready` catch-up).
  await expect.poll(() => live.open()).toBe(1);
  const streams = () => o.state.calls.filter((c) => c.path === '/widget/stream').length;
  expect(streams()).toBe(1);
  // A teammate takes over in the dashboard and replies: line, mode frame and reply all stream in.
  takeOver(o.state);
  agentReply(o.state, 'Hi, Ravi from Acme here.');
  await expect(log.locator('.sys[data-kind="takeover"]')).toHaveText(COPY.takeover);
  await expect(log).toContainText('Ravi from Acme here.');
  await expect(widget.getByTestId('subtitle')).toHaveText('Support team');
  await expect(widget.getByRole('button', { name: 'Talk to a person', exact: true })).toBeHidden();
  expect(streams()).toBe(1);
  expect(o.errors).toEqual([]);
});

test('slow answer: after 20 s a person is offered; AI typing is labelled', async ({ page }) => {
  await page.clock.install();
  const o = await open(page, { next: 'silent' });
  const { widget, live } = o;
  await ask(o, 'Where is my refund?');
  live.push('typing', { author: 'ai' });
  await expect(widget.getByText('Asha is typing...')).toBeVisible();
  const slow = widget.getByTestId('ai-slow');
  await expect(slow).toBeHidden();
  await page.clock.fastForward(21_000);
  await expect(slow).toContainText('This is taking longer than usual.');
  await slow.getByRole('button', { name: 'Talk to a person', exact: true }).click();
  await expect(o.log.locator('.sys[data-kind="handover"]')).toBeVisible();
  await expect(slow).toBeHidden();
  expect(o.errors).toEqual([]);
});

test('a sensitive question goes straight to the team with no AI answer', async ({ page }) => {
  const o = await open(page, { next: 'sensitive' });
  await ask(o, 'I was charged twice and want a chargeback');
  await expect(o.log.locator('.sys[data-kind="handover"]')).toHaveText(COPY.handover);
  await expect(o.widget.getByRole('article', { name: 'Answer from AI assistant' })).toHaveCount(0);
  await expect(o.widget.getByTestId('subtitle')).toHaveText('Support team');
});

test('classic chat without AI answers keeps the plain widget', async ({ page }) => {
  const o = await open(page, {
    config: { ...initialState().config, ai: { enabled: false, assistantName: 'AI assistant' } },
  });
  await expect(o.widget.getByTestId('ai-notice')).toHaveCount(0);
  await expect(o.widget.getByTestId('subtitle')).toBeHidden();
  await ask(o, 'Hello there');
  await expect(
    o.widget.getByRole('button', { name: 'Talk to a person', exact: true }),
  ).toBeHidden();
  await expect(o.widget.getByTestId('follow-up')).toBeHidden();
});

for (const width of [375, 768]) {
  test(`AI states fit at ${width} px, keep 44 px targets and pass axe`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 760 } });
    const page = await context.newPage();
    const o = await open(page);
    await ask(o, 'How do I reset my password?');
    const answer = o.widget.getByRole('article', { name: 'Answer from AI assistant' });
    await expect(answer).toBeVisible();
    const talk = o.widget.getByRole('button', { name: 'Talk to a person', exact: true });
    for (const target of [
      talk,
      answer.getByRole('button', { name: 'Resetting your password' }),
      o.widget.getByRole('button', { name: 'Yes, thanks' }),
      o.widget.getByRole('button', { name: 'No, talk to a person' }),
    ]) {
      const box = await target.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    // Nothing in the panel sticks out of the viewport or scrolls sideways.
    expect(await panelOverflow(page)).toEqual([]);
    const close = o.widget.getByRole('button', { name: 'Close support chat' });
    const closeBox = await close.boundingBox();
    expect(closeBox?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(closeBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    const check = async () => {
      const results = await new AxeBuilder({ page }).include('resolve-chat-widget').analyze();
      return results.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join('; ')}`);
    };
    expect(await check()).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`widget-ai-${width}.png`) });
    await talk.click();
    await expect(o.widget.getByTestId('follow-up')).toBeVisible();
    expect(await panelOverflow(page)).toEqual([]);
    expect(await check()).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`widget-handover-${width}.png`) });
    await context.close();
  });
}
