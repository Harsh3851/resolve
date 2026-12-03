import AxeBuilder from '@axe-core/playwright';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { expectNoHorizontalScroll, freshPreferences } from './support/app.js';
import { createAccount, signIn } from './support/identity.js';
import { addMember, bearer, createTicket, openDesk } from './support/ticketing.js';

// Per-ticket delete with the trash on the real API (T4 task 2): delete and spam, restore,
// delete permanently with the typed number, and who may do it.

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe.configure({ timeout: 90_000 });
test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('an admin deletes from the inbox, restores from Deleted tickets, then erases permanently', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'Trash Desk' });
  const desk = await openDesk(owner);
  const stamp = Date.now().toString(36);
  const keep = await createTicket(desk, { subject: `Keep me ${stamp}` });
  const gone = await createTicket(desk, { subject: `Delete me ${stamp}` });
  await signIn(page, owner);
  await page.goto('/inbox');
  const row = (n: number) => page.locator(`[data-testid="ticket-row"][data-number="${n}"]`);
  await expect(row(gone.number)).toBeVisible();

  await test.step('multi-select Delete asks first, then the row leaves the inbox', async () => {
    await row(gone.number).getByRole('checkbox').check();
    await page.getByTestId('bulk-delete').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(`Delete ticket #${gone.number}?`);
    await expect(dialog).toContainText('restored from Deleted tickets for 30 days');
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(row(gone.number)).toHaveCount(0);
    await expect(row(keep.number)).toBeVisible();
  });

  await test.step('the ticket is in Deleted tickets with who deleted it; restore brings it back', async () => {
    await page.getByTestId('inbox-trash-link').click();
    await expect(page).toHaveURL(/\/inbox\/deleted$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Deleted tickets' })).toBeVisible();
    const trashRow = page.locator(`[data-testid="trash-row"][data-number="${gone.number}"]`);
    await expect(trashRow).toContainText(gone.subject);
    await expect(trashRow).toContainText('by you');
    await expect(trashRow).toContainText('Erased on');
    const axe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(axe.violations.map((v) => v.id)).toEqual([]);
    await trashRow.getByTestId('trash-restore').click();
    await expect(trashRow).toHaveCount(0);
    await expect(page.getByTestId('trash-empty')).toBeVisible();
    await page.goto('/inbox');
    await expect(row(gone.number)).toBeVisible();
  });

  await test.step('mark as spam from the ticket page, then delete permanently with the number', async () => {
    await page.goto(`/tickets/${gone.id}`);
    await page.getByTestId('ticket-spam').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Mark as spam' }).click();
    await expect(page).toHaveURL(/\/inbox/);
    await page.goto('/inbox/deleted');
    const trashRow = page.locator(`[data-testid="trash-row"][data-number="${gone.number}"]`);
    await expect(trashRow).toContainText('Spam');
    await trashRow.getByTestId('trash-purge').click();
    const confirm = trashRow.getByTestId('trash-purge-confirm');
    await expect(confirm).toBeDisabled();
    await trashRow.getByTestId('trash-purge-input').fill(String(gone.number + 1));
    await expect(confirm).toBeDisabled();
    await trashRow.getByTestId('trash-purge-input').fill(String(gone.number));
    await confirm.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('cannot be undone');
    await dialog.getByRole('button', { name: 'Erase permanently' }).click();
    await expect(trashRow).toHaveCount(0);
    const res = await desk.api.get(`/api/v1/workspaces/${desk.workspaceId}/tickets/${gone.id}`, {
      headers: bearer(desk),
    });
    expect(res.status()).toBe(404);
  });

  await test.step('Deleted tickets works on a phone without horizontal scroll', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto('/inbox/deleted');
    await expect(page.getByRole('heading', { level: 1, name: 'Deleted tickets' })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
  await desk.api.dispose();
});

test('agents can neither delete tickets nor open Deleted tickets', async ({ page }) => {
  const owner = await createAccount({ workspaceName: 'Agent Trash Desk' });
  const desk = await openDesk(owner);
  const ticket = await createTicket(desk);
  const agent = await addMember(desk, 'agent', 'Alex Agent');
  await signIn(page, agent);
  await page.goto('/inbox');
  const row = page.locator(`[data-testid="ticket-row"][data-number="${ticket.number}"]`);
  await expect(row).toBeVisible();
  await expect(page.getByTestId('inbox-trash-link')).toHaveCount(0);
  await row.getByRole('checkbox').check();
  await expect(page.getByTestId('bulk-bar')).toBeVisible();
  await expect(page.getByTestId('bulk-delete')).toHaveCount(0);
  await expect(page.getByTestId('bulk-spam')).toHaveCount(0);
  await page.goto(`/tickets/${ticket.id}`);
  await expect(page.getByTestId('ticket-subject')).toBeVisible();
  await expect(page.getByTestId('ticket-delete')).toHaveCount(0);
  await page.goto('/inbox/deleted');
  await expect(page).not.toHaveURL(/\/inbox\/deleted$/);
  await desk.api.dispose();
});
