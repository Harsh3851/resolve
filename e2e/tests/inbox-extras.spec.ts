import { anonymousTest as test, expect } from './support/fixtures.js';
import { freshPreferences } from './support/app.js';
import { createAccount, randomIp, signIn } from './support/identity.js';
import { addMember, bearer, getTicket, openDesk, outbox } from './support/ticketing.js';
import { inboundTicket } from './support/inbound.js';

// Follow-ups on the real API: the merge cue, the inbox badge, the held-mail screen and CSAT.

// These flows drive the real API, its job queue and the live stream: give each test room for a
// loaded CI machine (explicit per-test timeouts below still win). No fixed waits for state.
test.describe.configure({ timeout: 90_000 });
test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
});

test('a reply that could not be threaded offers a one-click merge into the earlier ticket', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const owner = await createAccount({ workspaceName: 'Merge Cue Desk' });
  const desk = await openDesk(owner);
  const customer = `e2e-cue-${Date.now().toString(36)}@example.com`;
  const first = await inboundTicket(desk, {
    from: customer,
    subject: `Where is my order ${Date.now().toString(36)}`,
    text: 'My order has not arrived yet.',
  });
  // Same conversation, but the sender is unverified (no SPF pass), so it is not threaded.
  const second = await inboundTicket(desk, {
    from: customer,
    subject: `Re: Where is my order ${Date.now().toString(36)}`,
    text: 'Any news?',
    inReplyTo: first.messageId,
  });
  expect((await getTicket(desk, second.id))['possibleDuplicateOfId']).toBe(first.id);

  await signIn(page, owner);
  await page.goto(`/tickets/${second.id}`);
  const cue = page.getByTestId('merge-cue');
  await expect(cue).toContainText(`Possible continuation of #${first.number}`);
  await expect(cue).toContainText('sender failed email checks');

  await test.step('the merge asks first (it cannot be undone), then lands on the earlier ticket', async () => {
    await cue.getByTestId('merge-cue-action').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(`Merge #${second.number} into #${first.number}?`);
    await expect(dialog).toContainText('failed email checks');
    await dialog.getByRole('button', { name: 'Merge tickets' }).click();
    await expect(page).toHaveURL(new RegExp(`/tickets/${first.id}$`));
    await expect
      .poll(async () => (await getTicket(desk, second.id))['mergedIntoId'])
      .toBe(first.id);
    await expect(page.getByTestId('merge-cue')).toHaveCount(0);
  });
  await desk.api.dispose();
});

test('the inbox badge counts open work; admins find held mail, agents do not', async ({
  page,
  browser,
}) => {
  const owner = await createAccount({ workspaceName: 'Held Mail Desk' });
  const desk = await openDesk(owner);
  await inboundTicket(desk, { subject: `Badge ${Date.now().toString(36)}`, text: 'Hello' });

  await signIn(page, owner);
  await page.goto('/inbox');
  await expect(page.getByRole('link', { name: /^Inbox/ })).toContainText('1');

  await page.goto('/settings/quarantine');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Held inbound mail');
  await expect(page.getByTestId('quarantine')).toContainText('No held mail');

  const ctx = await browser.newContext({ extraHTTPHeaders: { 'X-Forwarded-For': randomIp() } });
  const agentPage = await ctx.newPage();
  await signIn(agentPage, await addMember(desk, 'agent', 'Ada Agent'));
  await agentPage.goto('/settings/quarantine');
  await expect(agentPage.getByText('You do not have access to this page')).toBeVisible();
  await expect(agentPage.getByTestId('quarantine')).toHaveCount(0);
  await ctx.close();
  await desk.api.dispose();
});

test('CSAT: the emailed link preselects a rating but records it only on an explicit click', async ({
  page,
}) => {
  // The survey job runs a minute after the resolve (undo window), then the mail goes out.
  test.setTimeout(240_000);
  const owner = await createAccount({ workspaceName: 'CSAT Desk' });
  const desk = await openDesk(owner);
  const customer = `e2e-csat-${Date.now().toString(36)}@example.com`;
  const ticket = await inboundTicket(desk, {
    from: customer,
    subject: `Printer offline ${Date.now().toString(36)}`,
    text: 'My printer shows offline.',
    // Surveys go only to customers who wrote in with authenticated mail.
    verified: true,
  });
  const resolved = await desk.api.patch(
    `/api/v1/workspaces/${desk.workspaceId}/tickets/${ticket.id}`,
    { headers: bearer(desk), data: { status: 'resolved' } },
  );
  expect(resolved.status(), await resolved.text()).toBe(200);

  let link = '';
  await expect
    .poll(
      async () => {
        const mail = (await outbox()).find((m) => m.tag === 'csat_request' && m.to === customer);
        link = /https?:\/\/\S+\/csat#token=[^\s&]+&rating=2/.exec(mail?.text ?? '')?.[0] ?? '';
        return link;
      },
      { message: 'waiting for the CSAT email', timeout: 180_000, intervals: [2_000] },
    )
    .not.toBe('');
  const url = new URL(link);
  const token = new URLSearchParams(url.hash.slice(1)).get('token') ?? '';
  const survey = async () =>
    (await (await desk.api.get(`/api/v1/csat/${token}`)).json()) as { submitted: boolean };

  await page.goto(`${url.pathname}${url.hash}`);
  await expect(page.getByTestId('csat-form')).toContainText(`Ticket #${ticket.number}`);
  await expect(page.getByTestId('csat-rating-2')).toBeChecked();
  // Opening the link (as a mail scanner would) records nothing, and the token leaves the URL.
  expect((await survey()).submitted).toBe(false);
  expect(page.url()).not.toContain('token=');

  await page.getByText('Good', { exact: true }).click();
  await page.getByTestId('csat-comment').fill('Quick and clear.');
  await page.getByTestId('csat-submit').click();
  await expect(page.getByTestId('csat-thanks')).toBeVisible();
  await expect.poll(async () => (await survey()).submitted).toBe(true);

  // Opening the link again (a fresh document, not a same-page hash change) explains it was used.
  await page.goto('about:blank');
  await page.goto(`${url.pathname}${url.hash}`);
  await expect(page.getByTestId('csat-already')).toBeVisible();
  await desk.api.dispose();
});
