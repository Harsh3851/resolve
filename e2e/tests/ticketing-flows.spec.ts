import { type Page, type Request } from '@playwright/test';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { freshPreferences, trackConsole } from './support/app.js';
import { createAccount, randomIp, signIn } from './support/identity.js';
import {
  addMember,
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
    await expect(reply.getByTestId('delivery')).toContainText('Sent', { timeout: 20_000 });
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
      HtmlBody: '<p>The box was <b>crushed</b>.</p><img src="https://tracker.example/p.gif">',
      Headers: [{ Name: 'Message-ID', Value: `<pm-${Date.now()}@example.com>` }],
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  const live = page.getByTestId('ticket-row').filter({ hasText: subject });
  await expect(live).toBeVisible({ timeout: 15_000 });
  await expect(live).toContainText('Dana');

  await test.step('mail HTML renders sanitised, without remote images', async () => {
    await live.getByRole('link').click();
    const message = page.getByTestId('thread-message').first();
    await expect(message.locator('b')).toHaveText('crushed');
    await expect(message.locator('img')).toHaveCount(0);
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

test('SLA: targets are set in settings and a breach shows live on the ticket and in the inbox', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const owner = await createAccount({ workspaceName: 'SLA Desk' });
  const desk = await openDesk(owner);
  await signIn(page, owner);

  await test.step('validation, then a one-minute urgent first-response target', async () => {
    await page.goto('/settings/sla');
    const urgent = page.locator('[data-testid="sla-row"][data-priority="urgent"]');
    await urgent.getByTestId('first-value').fill('2');
    await urgent.getByTestId('first-unit').selectOption('hours');
    await urgent.getByTestId('resolution-value').fill('30');
    await urgent.getByTestId('resolution-unit').selectOption('minutes');
    await urgent.getByRole('button', { name: 'Set targets' }).click();
    await expect(urgent.getByTestId('sla-error')).toContainText('cannot be shorter');

    await urgent.getByTestId('first-value').fill('1');
    await urgent.getByTestId('first-unit').selectOption('minutes');
    await urgent.getByTestId('resolution-value').fill('1');
    await urgent.getByTestId('resolution-unit').selectOption('days');
    await urgent.getByRole('button', { name: 'Set targets' }).click();
    await expect(urgent).toContainText('Updated');
  });

  const ticket = await createTicket(desk, { priority: 'urgent', subject: 'Checkout is down' });
  await page.goto(`/tickets/${ticket.id}`);
  const first = page.locator('[data-testid="sla-panel"] [data-kind="first_response"]');
  await expect(first).toContainText(/left/);
  await expect(first).toHaveAttribute('data-state', /on_track|at_risk/);

  await test.step('the breach arrives over the stream (no reload)', async () => {
    await expect(first).toHaveAttribute('data-state', 'breached', { timeout: 120_000 });
    await expect
      .poll(async () => (await getTicket(desk, ticket.id))['sla'], { timeout: 60_000 })
      .toEqual(expect.objectContaining({ breached: true }));
  });

  await page.getByRole('link', { name: 'Inbox' }).first().click();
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
  const owner = await createAccount({ workspaceName: 'Bulk Desk' });
  const desk = await openDesk(owner);
  const a = await createTicket(desk, { subject: 'Bulk A', tags: ['vip'] });
  const b = await createTicket(desk, { subject: 'Bulk B' });
  const c = await createTicket(desk, { subject: 'Bulk C' });
  await signIn(page, owner);
  await openInbox(page);
  await expect(page.getByTestId('ticket-row')).toHaveCount(3);

  await test.step('j/k move, x selects, a assigns to me, e resolves', async () => {
    // Newest first: C, B, A.
    await page.keyboard.press('j');
    await expect(row(page, b.number).locator('.subject-link')).toBeFocused();
    await page.keyboard.press('x');
    await page.keyboard.press('k');
    await page.keyboard.press('x');
    await expect(page.getByTestId('bulk-bar')).toContainText('2 selected');
    await page.keyboard.press('a');
    await expect(row(page, c.number).getByTestId('row-assignee')).toContainText('You');
    await expect(row(page, b.number).getByTestId('row-assignee')).toContainText('You');
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await page.keyboard.press('e');
    await expect(row(page, a.number)).toHaveCount(0);
    await expect(page.getByTestId('ticket-row')).toHaveCount(2);
  });

  await test.step('bulk menu: set priority on the selection', async () => {
    await page.getByTestId('select-all').check();
    await page.getByTestId('bulk-menu').click();
    await page.getByRole('menuitem', { name: 'Priority: Urgent' }).click();
    await expect(row(page, b.number)).toContainText('Urgent');
    await expect(row(page, c.number)).toContainText('Urgent');
  });

  await test.step('filters live in the URL and save as a view', async () => {
    await page.getByTestId('filter-panel').locator('summary').click();
    await page.getByTestId('filter-panel').getByLabel('Urgent').check();
    await expect(page).toHaveURL(/priority=urgent/);
    await expect(page.getByTestId('ticket-row')).toHaveCount(2);
    await page.getByRole('button', { name: 'Save view' }).click();
    await page.getByLabel('View name').fill('My urgent');
    await page.getByLabel('View name').press('Enter');
    await expect(page.getByRole('button', { name: 'My urgent', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.reload();
    await expect(page.getByRole('button', { name: 'My urgent', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByTestId('ticket-search').fill('zzz-no-such-ticket');
    await expect(page.getByTestId('inbox-no-match')).toBeVisible();
    await page.getByRole('button', { name: 'Back to open tickets' }).click();
    await expect(page.getByTestId('ticket-row')).toHaveCount(2);
  });

  await test.step('a reply that fails keeps the draft and can be sent again', async () => {
    await page.goto(`/tickets/${b.id}`);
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
