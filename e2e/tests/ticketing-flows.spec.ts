import { type Page, type Request } from '@playwright/test';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { freshPreferences, setHidden, trackConsole } from './support/app.js';
import { createAccount, randomIp, signIn, uniqueEmail } from './support/identity.js';
import {
  addMember,
  bearer,
  createTicket,
  expectMail,
  getTicket,
  openDesk,
  outbox,
} from './support/ticketing.js';

// Phase 3 web: the support desk against the real API (tickets, email channels, SLA timers,
// realtime). Each test uses its own owner and workspace so live events never cross tests.

const row = (page: Page, n: number) =>
  page.locator(`[data-testid="ticket-row"][data-number="${n}"]`);

async function openInbox(page: Page): Promise<void> {
  await page.goto('/inbox');
  await expect(page.getByTestId('live-indicator')).toHaveAttribute('data-state', 'live');
}

// These flows drive the real API, its job queue and the live stream: give each test room for a
// loaded CI machine (explicit per-test timeouts below still win). No fixed waits for state.
test.describe.configure({ timeout: 90_000 });
test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
});

test('a ticket created through the API appears live; reply, note, assign, tag and resolve it', async ({
  page,
}) => {
  const console = trackConsole(page);
  const owner = await createAccount({ displayName: 'Olive Owner', workspaceName: 'Live Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);
  await openInbox(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();

  const customer = `e2e-cust-${Date.now().toString(36)}@example.com`;
  const ticket = await createTicket(desk, { email: customer, name: 'Casey Customer' });

  await test.step('the new ticket streams into the open inbox without a reload', async () => {
    await expect(row(page, ticket.number)).toContainText(ticket.subject, { timeout: 15_000 });
    await expect(row(page, ticket.number)).toContainText('Casey Customer');
    await expect(row(page, ticket.number).getByTestId('row-assignee')).toContainText('Unassigned');
  });

  await test.step('open it: thread, customer and properties', async () => {
    await row(page, ticket.number).getByRole('link').click();
    await expect(page.getByTestId('ticket-subject')).toContainText(ticket.subject);
    await expect(page.getByTestId('thread-message')).toHaveCount(1);
    await expect(page.getByTestId('thread-message').first()).toContainText('Customer');
    await expect(page.getByTestId('customer-panel')).toContainText(customer);
  });

  await test.step('reply: queued, then sent, and the customer gets the email', async () => {
    const text = `Thanks Casey, we are on it (${Date.now().toString(36)})`;
    await page.getByTestId('composer-text').fill(text);
    await page.getByTestId('composer-send').click();
    const reply = page.getByTestId('thread-message').filter({ hasText: text });
    await expect(reply).toContainText('Reply');
    await expect(reply.getByTestId('delivery')).toContainText(/Queued|Sent/);
    await expect(page.getByTestId('composer-text')).toHaveValue('');
    await expectMail('ticket_reply', customer, text);
    // Delivery runs on the job queue: allow for a loaded machine.
    await expect(reply.getByTestId('delivery')).toContainText('Sent', { timeout: 45_000 });
    // Replies default to "waiting on the customer".
    await expect(page.getByTestId('ticket-status')).toContainText('Pending');
  });

  await test.step('an internal note is shown as a note and never emailed', async () => {
    const note = `Internal: customer on the legacy plan ${Date.now().toString(36)}`;
    await page.getByTestId('mode-note').click();
    await page.getByTestId('composer-text').fill(note);
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('thread-message').filter({ hasText: note })).toContainText(
      'Internal note',
    );
    expect((await outbox()).some((m) => m.text.includes(note))).toBe(false);
  });

  await test.step('assign to me, tag and resolve (saved on the server)', async () => {
    await page.getByTestId('assign-me').click();
    await expect(page.getByTestId('prop-assignee')).toHaveValue(desk.userId);
    await page.getByTestId('tag-input').fill('Billing');
    await page.getByTestId('tag-input').press('Enter');
    await expect(page.getByTestId('ticket-tags')).toContainText('billing');
    await page.getByTestId('prop-status').selectOption('resolved');
    await expect(page.getByTestId('ticket-status')).toContainText('Resolved');
    await expect
      .poll(async () => {
        const t = await getTicket(desk, ticket.id);
        return [t['assigneeId'], t['status'], (t['tags'] as string[]).join(',')];
      })
      .toEqual([desk.userId, 'resolved', 'billing']);
  });

  await test.step('resolved tickets leave the open view and show under All tickets', async () => {
    await page.getByRole('link', { name: 'Inbox' }).first().click();
    await expect(page.getByTestId('inbox-empty')).toBeVisible();
    await page.locator('[data-view="all"]').click();
    await expect(row(page, ticket.number)).toBeVisible();
    await expect(row(page, ticket.number).getByTestId('row-status')).toContainText('Resolved');
    await expect(page).toHaveURL(/status=all/);
  });

  expect(console.errors).toEqual([]);
  await desk.api.dispose();
});

test('a reply delivered before its own response arrives still ends as Sent', async ({ page }) => {
  // A reply is handed to the job queue when it commits, so on a loaded machine its mail can be
  // out, and the "sent" event on the page, before the response to the request that created the
  // message. The page then learns of the message last, in the state it was created in (queued).
  const owner = await createAccount({ workspaceName: 'Delivery Race Desk' });
  const desk = await openDesk(owner);
  const customer = uniqueEmail('race-customer');
  const ticket = await createTicket(desk, { email: customer });
  await signIn(page, owner);
  await page.goto(`/tickets/${ticket.id}`);
  await expect(page.getByTestId('live-indicator')).toHaveAttribute('data-state', 'live');
  await expect(page.getByTestId('thread-message')).toHaveCount(1);

  const text = `Sent before the response (${Date.now().toString(36)})`;
  await page.route('**/tickets/*/replies', async (route) => {
    const response = await route.fetch();
    // Hold the response until the mail is out and its event has had time to reach the page.
    await expectMail('ticket_reply', customer, text);
    await new Promise((r) => setTimeout(r, 1_500));
    await route.fulfill({ response });
  });
  await page.getByTestId('composer-text').fill(text);
  await page.getByTestId('composer-send').click();
  const reply = page.getByTestId('thread-message').filter({ hasText: text });
  await expect(reply).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByTestId('composer-text')).toHaveValue('', { timeout: 30_000 });
  // No reload and no further event: what is shown now is what stays.
  await expect(reply.getByTestId('delivery')).toContainText('Sent');
  await page.unroute('**/tickets/*/replies');
  await desk.api.dispose();
});

test('a reply made while this tab was in the background shows as Sent once the stream resumes', async ({
  page,
}) => {
  // The tab has one event stream (the hub). Hidden for five minutes it lets the stream go, and
  // resumes with Last-Event-ID when shown again. A reply made meanwhile in another session, and
  // its delivery, then arrive as a replay: the page must end on "Sent", with no reload.
  const owner = await createAccount({ workspaceName: 'Background Tab Desk' });
  const desk = await openDesk(owner);
  const customer = uniqueEmail('background-customer');
  const ticket = await createTicket(desk, { email: customer });
  await signIn(page, owner);
  // The browser clock is under test control (the five minutes); the server keeps real time.
  await page.clock.install();
  await page.goto(`/tickets/${ticket.id}`);
  const live = page.getByTestId('live-indicator');
  await expect(live).toHaveAttribute('data-state', 'live');
  await expect(page.getByTestId('thread-message')).toHaveCount(1);

  await setHidden(page, true);
  await page.clock.fastForward('05:01');
  await expect(live).toHaveAttribute('data-state', 'paused');

  const text = `Sent from another session (${Date.now().toString(36)})`;
  const sent = await desk.api.post(
    `/api/v1/workspaces/${desk.workspaceId}/tickets/${ticket.id}/replies`,
    { headers: bearer(desk), data: { text } },
  );
  expect(sent.status(), await sent.text()).toBe(201);
  await expectMail('ticket_reply', customer, text);
  // The stream is released: nothing of this has reached the page.
  await expect(page.getByTestId('thread-message')).toHaveCount(1);

  await setHidden(page, false);
  await expect(live).toHaveAttribute('data-state', 'live');
  const reply = page.getByTestId('thread-message').filter({ hasText: text });
  await expect(reply).toHaveCount(1);
  await expect(reply.getByTestId('delivery')).toContainText('Sent');
  await desk.api.dispose();
});

test('email channel: a Postmark webhook turns inbound mail into a live ticket', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'Webhook Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);

  const { url, username, password, address } =
    await test.step('connect a Postmark channel; secrets and setup steps are shown once', async () => {
      await page.goto('/settings/channels');
      await page.getByRole('radio', { name: /Postmark/ }).check();
      await page.getByLabel('Channel name').fill('Support');
      await page.getByRole('button', { name: 'Connect channel' }).click();
      const issued = page.getByTestId('channel-issued');
      await expect(issued).toContainText('Set up "Support"');
      await expect(issued).toContainText('In Postmark');
      const webhook = (await issued.getByTestId('channel-webhook-url').textContent()) ?? '';
      const secret = (await issued.getByTestId('channel-password').textContent()) ?? '';
      const user = (await issued.locator('code').nth(2).textContent()) ?? '';
      const inbound = (await issued.getByTestId('channel-address').textContent()) ?? '';
      expect(inbound).toMatch(/^support\+[a-z0-9-]+@resolve-e2e\.test$/);
      await expect(page.getByTestId('channel-row')).toHaveCount(1);
      return {
        url: webhook.trim(),
        username: user.trim(),
        password: secret.trim(),
        address: inbound,
      };
    });

  await openInbox(page);
  const subject = `Order 1042 arrived damaged ${Date.now().toString(36)}`;
  const path = new URL(url).pathname;
  const res = await desk.api.post(path, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
      'X-Forwarded-For': randomIp(),
    },
    data: {
      MessageID: `pm-${Date.now()}`,
      From: 'Dana <dana@example.com>',
      FromFull: { Email: 'dana@example.com', Name: 'Dana' },
      To: address,
      ToFull: [{ Email: address }],
      Subject: subject,
      TextBody: 'The box was crushed.',
      HtmlBody:
        '<p style="position:fixed;inset:0" onclick="alert(1)">The box was <b>crushed</b>.</p>' +
        '<img src="https://tracker.example/p.gif" onerror="alert(2)">' +
        '<script>alert(3)</script><style>body{display:none}</style>' +
        '<a href="javascript:alert(4)">click me</a> ' +
        '<a href="https://evil.example/login">https://www.mybank.com</a> ' +
        '<a href="https://docs.example.com/guide">the guide</a>',
      Headers: [{ Name: 'Message-ID', Value: `<pm-${Date.now()}@example.com>` }],
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  const live = page.getByTestId('ticket-row').filter({ hasText: subject });
  await expect(live).toBeVisible({ timeout: 15_000 });
  await expect(live).toContainText('Dana');

  await test.step('hostile mail HTML renders inert, and links show where they go', async () => {
    const dialogs: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    await live.getByRole('link').click();
    const message = page.getByTestId('thread-message').first();
    await expect(message.locator('b')).toHaveText('crushed');
    const body = message.locator('.mail-html');
    for (const selector of ['img', 'script', 'style', '[style]', '[onclick]', '[onerror]']) {
      await expect(body.locator(selector), selector).toHaveCount(0);
    }
    await expect(body.locator('a[href^="javascript"]')).toHaveCount(0);
    await expect(message).toContainText('(warning: goes to evil.example)');
    await expect(message).toContainText('the guide (docs.example.com)');
    await expect(page.locator('body')).toBeVisible();
    // Postmark mail without an SPF pass for the sender's domain is unverified.
    await expect(page.getByTestId('unverified-sender')).toBeVisible();
    await expect(page.getByTestId('ticket-sender')).toContainText('Dana ‹dana@example.com›');
    expect(dialogs).toEqual([]);
  });

  await test.step('a look-alike of the workspace domain is flagged', async () => {
    // Members use example.com addresses; examp1e.com imitates it.
    const spoof = await createTicket(desk, { email: 'ceo@examp1e.com', name: 'The CEO' });
    await page.goto(`/tickets/${spoof.id}`);
    await expect(page.getByTestId('sender-risk')).toContainText('Look-alike of example.com');
    await expect(page.getByTestId('ticket-sender')).toContainText('The CEO ‹ceo@examp1e.com›');
  });

  await test.step('rotating secrets issues a new password', async () => {
    await page.goto('/settings/channels');
    await page.getByRole('button', { name: 'Rotate secrets of Support' }).click();
    await page.getByRole('button', { name: 'Rotate secrets' }).last().click();
    await expect(page.getByTestId('channel-issued')).toContainText('New secrets for "Support"');
    const rotated = await page.getByTestId('channel-password').textContent();
    expect(rotated?.trim()).not.toBe(password);
  });
  await desk.api.dispose();
});

async function urgentOneMinutePolicy(page: Page): Promise<void> {
  await page.goto('/settings/sla');
  const urgent = page.locator('[data-testid="sla-row"][data-priority="urgent"]');
  await urgent.getByTestId('first-value').fill('1');
  await urgent.getByTestId('first-unit').selectOption('minutes');
  await urgent.getByTestId('resolution-value').fill('1');
  await urgent.getByTestId('resolution-unit').selectOption('days');
  await urgent.getByRole('button', { name: 'Set targets' }).click();
  await expect(urgent).toContainText('Updated');
}

test('SLA: targets are validated in settings; the countdown turns overdue (controlled clock)', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'SLA Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);

  await test.step('a resolution target shorter than the first response is refused', async () => {
    await page.goto('/settings/sla');
    const urgent = page.locator('[data-testid="sla-row"][data-priority="urgent"]');
    await urgent.getByTestId('first-value').fill('2');
    await urgent.getByTestId('first-unit').selectOption('hours');
    await urgent.getByTestId('resolution-value').fill('30');
    await urgent.getByTestId('resolution-unit').selectOption('minutes');
    await urgent.getByRole('button', { name: 'Set targets' }).click();
    await expect(urgent.getByTestId('sla-error')).toContainText('cannot be shorter');
  });
  await urgentOneMinutePolicy(page);

  const ticket = await createTicket(desk, { priority: 'urgent', subject: 'Checkout is down' });
  // The browser clock is under test control; the server keeps real time.
  await page.clock.install();
  await page.goto(`/tickets/${ticket.id}`);
  const first = page.locator('[data-testid="sla-panel"] [data-kind="first_response"]');
  await expect(first).toContainText(/left/);
  await expect(first).toHaveAttribute('data-state', 'at_risk');
  await page.clock.fastForward('01:30');
  await expect(first).toHaveAttribute('data-state', 'breached');
  await expect(first).toContainText(/overdue/);
  await desk.api.dispose();
});

test('SLA: the server-recorded breach arrives live (real time, E2E_SLOW=1)', async ({ page }) => {
  test.skip(process.env['E2E_SLOW'] !== '1', 'waits for a real one-minute SLA timer');
  test.setTimeout(180_000);
  const owner = await createAccount({ workspaceName: 'SLA Live Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);
  await urgentOneMinutePolicy(page);
  const ticket = await createTicket(desk, { priority: 'urgent', subject: 'Checkout is down' });
  await openInbox(page);
  await expect
    .poll(async () => (await getTicket(desk, ticket.id))['sla'], { timeout: 120_000 })
    .toEqual(expect.objectContaining({ breached: true }));
  await expect(row(page, ticket.number).getByTestId('row-sla')).toContainText('Breached');
  await page.locator('[data-view="breached"]').click();
  await expect(row(page, ticket.number)).toBeVisible();
  await desk.api.dispose();
});

test('roles: viewers read only, agents work tickets, only admins manage channels', async ({
  browser,
}) => {
  const owner = await createAccount({ workspaceName: 'Roles Desk' });
  const desk = await openDesk(owner);
  const ticket = await createTicket(desk, { subject: 'Password reset loop' });
  const viewer = await addMember(desk, 'viewer', 'Vera Viewer');
  const agent = await addMember(desk, 'agent', 'Avi Agent');

  const viewerCtx = await browser.newContext({
    extraHTTPHeaders: { 'X-Forwarded-For': randomIp() },
  });
  const agentCtx = await browser.newContext({
    extraHTTPHeaders: { 'X-Forwarded-For': randomIp() },
  });
  try {
    const v = await viewerCtx.newPage();
    await signIn(v, viewer);
    await openInbox(v);
    await expect(row(v, ticket.number)).toBeVisible();
    await expect(v.getByTestId('select-all')).toHaveCount(0);
    await expect(v.getByRole('link', { name: 'New ticket' })).toHaveCount(0);
    await row(v, ticket.number).getByRole('link').click();
    await expect(v.getByTestId('read-only-role')).toBeVisible();
    await expect(v.getByTestId('composer')).toHaveCount(0);
    await expect(v.getByTestId('prop-status')).toHaveCount(0);
    await v.goto('/settings/channels');
    await expect(v.getByTestId('no-access')).toBeVisible();
    await v.goto('/settings/sla');
    await expect(v.getByTestId('sla-read-only')).toBeVisible();
    await v.goto('/tickets/new');
    await expect(v.getByTestId('no-access')).toBeVisible();

    const a = await agentCtx.newPage();
    await signIn(a, agent);
    await a.goto(`/tickets/${ticket.id}`);
    await expect(a.getByTestId('composer')).toBeVisible();
    await a.getByTestId('prop-assignee').selectOption({ label: 'Avi Agent (you)' });
    await expect.poll(async () => (await getTicket(desk, ticket.id))['assigneeId']).not.toBeNull();
    // The viewer's inbox shows the new assignee.
    await v.goto('/inbox');
    await expect(row(v, ticket.number).getByTestId('row-assignee')).toContainText('Avi Agent');
    await a.goto('/settings/channels');
    await expect(a.getByTestId('no-access')).toBeVisible();
    await a.goto('/settings/sla');
    await expect(a.getByTestId('sla-read-only')).toBeVisible();
  } finally {
    await viewerCtx.close();
    await agentCtx.close();
    await desk.api.dispose();
  }
});

test('reconnect: events missed while offline are replayed with Last-Event-ID', async ({
  page,
  context,
}) => {
  const owner = await createAccount({ workspaceName: 'Replay Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);
  const streams: Request[] = [];
  page.on('request', (r) => {
    if (r.url().includes(`/workspaces/${desk.workspaceId}/events`)) streams.push(r);
  });
  await openInbox(page);
  const before = await createTicket(desk, { subject: 'Before the outage' });
  await expect(row(page, before.number)).toBeVisible({ timeout: 15_000 });

  await context.setOffline(true);
  await expect(page.getByTestId('live-indicator')).not.toHaveAttribute('data-state', 'live', {
    timeout: 15_000,
  });
  const missed = await createTicket(desk, { subject: 'Created during the outage' });
  await context.setOffline(false);

  await expect(row(page, missed.number)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('live-indicator')).toHaveAttribute('data-state', 'live');
  const resumed = streams.slice(1).map((r) => r.headers()['last-event-id']);
  expect(resumed.some((id) => id !== undefined && Number(id) > 0)).toBe(true);
  await desk.api.dispose();
});

test('inbox: keyboard and bulk actions, saved views, and the failure paths', async ({ page }) => {
  // One long story (keyboard, undo, bulk, views, drafts, merge): more steps than the default 30 s.
  test.setTimeout(90_000);
  const owner = await createAccount({ workspaceName: 'Bulk Desk' });
  const desk = await openDesk(owner);
  const a = await createTicket(desk, { subject: 'Bulk A', tags: ['vip'] });
  const b = await createTicket(desk, { subject: 'Bulk B' });
  const c = await createTicket(desk, { subject: 'Bulk C' });
  await signIn(page, owner);
  await openInbox(page);
  await expect(page.getByTestId('ticket-row')).toHaveCount(3);
  await test.step('shortcuts never act on an implicit target (review H2)', async () => {
    const bulk: string[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/tickets/bulk')) bulk.push(r.method());
    });
    await page.keyboard.press('e');
    await page.keyboard.press('a');
    await page.keyboard.press('x');
    await page.waitForTimeout(800);
    expect(bulk).toEqual([]);
    await expect(page.getByTestId('bulk-bar')).toHaveCount(0);
  });

  await test.step('j/k move real focus, x selects, a assigns the selection, e resolves the focused row', async () => {
    // Newest first: C, B, A. The first j focuses the first row.
    await page.keyboard.press('j');
    await expect(row(page, c.number).locator('.subject-link')).toBeFocused();
    await page.keyboard.press('j');
    await expect(row(page, b.number).locator('.subject-link')).toBeFocused();
    await page.keyboard.press('x');
    await page.keyboard.press('k');
    await expect(row(page, c.number).locator('.subject-link')).toBeFocused();
    await page.keyboard.press('x');
    await expect(page.getByTestId('bulk-bar')).toContainText('2 selected');
    await page.keyboard.press('a');
    await expect(row(page, c.number).getByTestId('row-assignee')).toContainText('You');
    await expect(row(page, b.number).getByTestId('row-assignee')).toContainText('You');
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect(row(page, a.number).locator('.subject-link')).toBeFocused();
    await page.keyboard.press('e');
    await expect(row(page, a.number)).toHaveCount(0);
    await expect(page.getByTestId('ticket-row')).toHaveCount(2);
  });

  await test.step('Undo puts the resolved ticket back', async () => {
    await page.getByRole('button', { name: 'Undo' }).last().click();
    await expect(row(page, a.number)).toBeVisible();
    await expect.poll(async () => (await getTicket(desk, a.id))['status']).toBe('open');
  });

  await test.step('closing in bulk asks first; cancelling changes nothing', async () => {
    const bulk: string[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/tickets/bulk')) bulk.push(r.method());
    });
    await page.getByTestId('select-all').check();
    await page.getByTestId('bulk-menu').click();
    await page.getByRole('menuitem', { name: 'Close' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Close 3 tickets?');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(bulk).toEqual([]);
    await expect(page.getByTestId('ticket-row')).toHaveCount(3);
  });

  await test.step('bulk menu: set priority on the selection', async () => {
    await expect(page.getByTestId('select-all')).toBeChecked();
    await page.getByTestId('bulk-menu').click();
    await page.getByRole('menuitem', { name: 'Priority: Urgent' }).click();
    await expect(row(page, b.number)).toContainText('Urgent');
    await expect(row(page, c.number)).toContainText('Urgent');
    await expect(row(page, a.number)).toContainText('Urgent');
  });

  await test.step('Enter opens with focus on the heading; Back returns to the same row (M5)', async () => {
    await row(page, b.number).locator('.subject-link').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('ticket-subject')).toBeFocused();
    await page.goBack();
    await expect(row(page, b.number).locator('.subject-link')).toBeFocused();
  });

  await test.step('filters live in the URL and save as a server view with a count', async () => {
    await page.getByTestId('filter-panel').locator('summary').click();
    await page.getByTestId('filter-panel').getByLabel('Urgent').check();
    await expect(page).toHaveURL(/priority=urgent/);
    await expect(page.getByTestId('ticket-row')).toHaveCount(3);
    await page.getByRole('button', { name: 'Save view' }).click();
    await page.getByLabel('View name').fill('My urgent');
    await page.getByLabel('View name').press('Enter');
    // The accessible name carries the count ("My urgent, 3 tickets") once it arrives.
    const saved = page.getByRole('button', { name: /^My urgent\b/ });
    await expect(saved).toHaveAttribute('aria-pressed', 'true');
    // Saved on the server, not in this browser.
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).some((k) => k.startsWith('rs.inbox.views')),
      ),
    ).toBe(false);
    await page.reload();
    await expect(saved).toHaveAttribute('aria-pressed', 'true');
    await expect(saved.getByTestId('view-count')).toContainText('3', { timeout: 20_000 });
    await expect(page.locator('[data-view="open"]').getByTestId('view-count')).toBeVisible();
    await page.getByTestId('ticket-search').fill('zzz-no-such-ticket');
    await expect(page.getByTestId('inbox-no-match')).toBeVisible();
    await page.getByRole('button', { name: 'Back to open tickets' }).click();
    await expect(page.getByTestId('ticket-row')).toHaveCount(3);
  });

  await test.step('drafts survive leaving the ticket and never cross Reply/Note (review M4)', async () => {
    await page.goto(`/tickets/${b.id}`);
    const box = page.getByTestId('composer-text');
    await box.fill('Reply draft kept');
    await page.getByTestId('mode-note').click();
    await expect(box).toHaveValue('');
    await expect(page.getByTestId('composer-label')).toContainText('never emailed');
    await box.fill('Note draft kept');
    await page.goto('/inbox');
    await page.goto(`/tickets/${b.id}`);
    await expect(box).toHaveValue('Reply draft kept');
    await page.getByTestId('mode-note').click();
    await expect(box).toHaveValue('Note draft kept');
    await box.fill('');
    await page.getByTestId('mode-reply').click();
    await box.fill('');
  });

  await test.step('a reply that fails keeps the draft and can be sent again', async () => {
    await page.route('**/replies', (route) => route.abort());
    await page.getByTestId('composer-text').fill('Draft that must survive');
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('composer-error')).toContainText('not sent');
    await expect(page.getByTestId('composer-text')).toHaveValue('Draft that must survive');
    await page.unroute('**/replies');
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('composer-text')).toHaveValue('');
    await expect(
      page.getByTestId('thread-message').filter({ hasText: 'Draft that must survive' }),
    ).toBeVisible();
  });

  await test.step('merge: unknown numbers are refused, a real duplicate is merged', async () => {
    await page.getByTestId('merge-input').fill('#99999');
    await page.getByRole('button', { name: 'Merge', exact: true }).click();
    await expect(page.getByTestId('merge-error')).toContainText('#99999 was not found');
    await page.getByTestId('merge-input').fill(`#${c.number}`);
    await page.getByRole('button', { name: 'Merge', exact: true }).click();
    await page.getByRole('button', { name: 'Merge tickets' }).click();
    await expect(
      page.getByTestId('thread-message').filter({ hasText: 'export button' }),
    ).toHaveCount(2);
    await page.goto(`/tickets/${c.id}`);
    await expect(page.getByTestId('merged-callout')).toBeVisible();
  });

  await test.step('unknown and malformed ticket links show not found', async () => {
    await page.goto('/tickets/0123456789abcdef01234567');
    await expect(page.getByTestId('ticket-not-found')).toBeVisible();
    await page.goto('/tickets/not-a-ticket');
    await expect(page.getByTestId('ticket-not-found')).toBeVisible();
  });
  await desk.api.dispose();
});

test('ticket properties apply only on confirmation, never on arrow keys (review H1)', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'Select Desk' });
  const desk = await openDesk(owner);
  const ticket = await createTicket(desk, { subject: 'Arrow keys must not save' });
  await signIn(page, owner);
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' || r.url().endsWith('/assign')) writes.push(r.url());
  });
  await page.goto(`/tickets/${ticket.id}`);

  await test.step('three ArrowDowns on Status send nothing; Enter applies once', async () => {
    const status = page.getByTestId('prop-status');
    await status.focus();
    for (let i = 0; i < 3; i++) await status.press('ArrowDown');
    await page.waitForTimeout(500);
    expect(writes).toEqual([]);
    await expect(status).toHaveAttribute('data-staged', '');
    // Open -> Pending -> Resolved -> Closed was only browsed; step back to Resolved and apply.
    await status.press('ArrowUp');
    await status.press('Enter');
    await expect.poll(() => writes.length).toBe(1);
    await expect.poll(async () => (await getTicket(desk, ticket.id))['status']).toBe('resolved');
  });

  await test.step('Priority and Assignee: arrows stage, Escape reverts, nothing is sent', async () => {
    const before = writes.length;
    for (const id of ['prop-priority', 'prop-assignee']) {
      const select = page.getByTestId(id);
      await select.focus();
      await select.press('ArrowDown');
      await expect(page.getByTestId(`${id}-apply`)).toBeVisible();
      await select.press('Escape');
      await expect(page.getByTestId(`${id}-apply`)).toHaveCount(0);
    }
    await page.waitForTimeout(500);
    expect(writes.length).toBe(before);
  });

  await test.step('choosing Closed asks first; cancelling keeps the ticket open', async () => {
    const before = writes.length;
    await page.getByTestId('prop-status').selectOption('closed');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Close #');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(writes.length).toBe(before);
    await expect(page.getByTestId('ticket-status')).not.toContainText('Closed');
  });

  await test.step('inbox filters: arrows do not navigate until applied', async () => {
    await openInbox(page);
    await page.getByTestId('filter-panel').locator('summary').click();
    const assignee = page.getByTestId('filter-assignee');
    await assignee.focus();
    await assignee.press('ArrowDown');
    await assignee.press('ArrowDown');
    await expect(page).not.toHaveURL(/assignee=/);
    await assignee.press('Enter');
    await expect(page).toHaveURL(/assignee=none/);
  });
  await desk.api.dispose();
});

test('realtime races: event before the bulk response, and a reset frame (review M2/M6)', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'Race Desk' });
  const desk = await openDesk(owner);
  const t1 = await createTicket(desk, { subject: 'Race one' });
  await createTicket(desk, { subject: 'Race two' });
  await signIn(page, owner);

  await test.step('a reset frame makes the inbox refetch', async () => {
    let served = false;
    await page.route('**/events', async (route) => {
      if (served) return route.continue();
      served = true;
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: 'retry: 200\nevent: reset\ndata: {"reason":"retention","headSeq":1}\n\n',
      });
    });
    const lists: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'GET' && r.url().includes('/tickets?')) lists.push(r.url());
    });
    await page.goto('/inbox');
    await expect(page.getByTestId('ticket-row')).toHaveCount(2);
    await expect.poll(() => lists.length).toBeGreaterThanOrEqual(2);
    await page.unroute('**/events');
    await expect(page.getByTestId('live-indicator')).toHaveAttribute('data-state', 'live');
  });

  await test.step('the live event beats the HTTP response: no fallback refetch', async () => {
    await page.route('**/tickets/bulk', async (route) => {
      const response = await route.fetch();
      await new Promise((r) => setTimeout(r, 1500));
      await route.fulfill({ response });
    });
    const lists: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'GET' && r.url().includes('/tickets?')) lists.push(r.url());
    });
    await row(page, t1.number).locator('input[type="checkbox"]').check();
    await page.getByTestId('bulk-menu').click();
    await page.getByRole('menuitem', { name: 'Priority: High' }).click();
    await expect(row(page, t1.number)).toContainText('High');
    // Past the 8 s fallback window: still High, and no list refetch happened.
    await page.waitForTimeout(9_500);
    await expect(row(page, t1.number)).toContainText('High');
    expect(lists).toEqual([]);
    await page.unroute('**/tickets/bulk');
  });
  await desk.api.dispose();
});

test('bulk changes queue: Undo or a second shortcut during a change in flight is never lost (N1)', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'Queue Desk' });
  const desk = await openDesk(owner);
  const a = await createTicket(desk, { subject: 'Queue A' });
  const b = await createTicket(desk, { subject: 'Queue B' });
  const c = await createTicket(desk, { subject: 'Queue C' });
  await signIn(page, owner);
  await openInbox(page);
  await expect(page.getByTestId('ticket-row')).toHaveCount(3);

  // C resolved normally: its toast offers Undo.
  await row(page, c.number).locator('.subject-link').focus();
  await page.keyboard.press('e');
  await expect(row(page, c.number)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(1);

  // From now on every bulk call takes 1.5 s: B and A are queued behind each other, and the
  // Undo for C is clicked while B is still in flight.
  await page.route('**/tickets/bulk', async (route) => {
    const response = await route.fetch();
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ response });
  });
  await row(page, b.number).locator('.subject-link').focus();
  await page.keyboard.press('e');
  await row(page, a.number).locator('.subject-link').focus();
  await page.keyboard.press('e');
  await page.getByRole('button', { name: 'Undo' }).first().click();
  await expect(page.getByTestId('bulk-saving')).toBeVisible();

  await expect
    .poll(
      async () => Promise.all([a, b, c].map(async (t) => (await getTicket(desk, t.id))['status'])),
      { timeout: 20_000 },
    )
    .toEqual(['resolved', 'resolved', 'open']);
  await expect(row(page, c.number)).toBeVisible();
  await page.unroute('**/tickets/bulk');
  await desk.api.dispose();
});

test("Undo never overwrites someone else's change made in the meantime (N1)", async ({ page }) => {
  const owner = await createAccount({ workspaceName: 'Conflict Desk' });
  const desk = await openDesk(owner);
  const t = await createTicket(desk, { subject: 'Changed meanwhile' });
  await signIn(page, owner);
  await page.goto(`/inbox?status=all`);
  await expect(row(page, t.number)).toBeVisible();
  await row(page, t.number).locator('.subject-link').focus();
  await page.keyboard.press('e');
  await expect(row(page, t.number).getByTestId('row-status')).toContainText('Resolved');

  // Another session changes the ticket before Undo is clicked.
  const res = await desk.api.patch(`/api/v1/workspaces/${desk.workspaceId}/tickets/${t.id}`, {
    headers: bearer(desk),
    data: { priority: 'urgent' },
  });
  expect(res.status(), await res.text()).toBe(200);
  await expect(row(page, t.number)).toContainText('Urgent');

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('1 ticket was changed by someone else')).toBeVisible();
  await page.waitForTimeout(1000);
  expect((await getTicket(desk, t.id))['status']).toBe('resolved');
  await desk.api.dispose();
});
