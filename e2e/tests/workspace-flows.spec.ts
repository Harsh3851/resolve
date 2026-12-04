import { type APIRequestContext, type Page } from '@playwright/test';
import { anonymousTest as test, expect } from './support/fixtures.js';
import {
  type TestAccount,
  PASSWORD,
  accessToken,
  apiContext,
  createAccount,
  mailToken,
  randomIp,
  signIn,
  uniqueEmail,
} from './support/identity.js';

// Phase 2 web: workspaces, invitations, roles and permissions, API keys and sessions through
// the UI, against the real API. Direct API calls are used only to prove server enforcement.

interface Me {
  user: { id: string };
  workspaces: { id: string; name: string; role: string }[];
}

async function me(api: APIRequestContext, token: string): Promise<Me> {
  const res = await api.get('/api/v1/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status()).toBe(200);
  return (await res.json()) as Me;
}

async function openSwitcher(page: Page): Promise<void> {
  await page.getByTestId('workspace-switcher').click();
}

async function confirmDialog(page: Page, label: string): Promise<void> {
  await page.getByRole('alertdialog').getByRole('button', { name: label }).click();
}

test('owner and invitee: workspaces, invitations, roles, permissions, API keys, sign out', async ({
  page,
  browser,
}) => {
  test.slow();
  const owner = await createAccount({ displayName: 'Olive Owner', workspaceName: 'Acme Help' });
  const inviteeEmail = uniqueEmail('invitee');
  const api = await apiContext();
  const inviteeContext = await browser.newContext({
    extraHTTPHeaders: { 'X-Forwarded-For': randomIp() },
  });
  const invitee = await inviteeContext.newPage();

  try {
    await signIn(page, owner);
    await page.goto('/inbox');

    await test.step('create a second workspace from the switcher, then switch back', async () => {
      await openSwitcher(page);
      await page.getByRole('menuitem', { name: 'Create workspace' }).click();
      await expect(page).toHaveURL(/\/workspaces\/new$/);
      await page.getByLabel('Workspace name').fill('Acme Labs');
      await page.getByRole('button', { name: 'Create workspace' }).click();
      await expect(page).toHaveURL(/\/inbox$/);
      await expect(page.getByTestId('workspace-switcher')).toContainText('Acme Labs');

      await openSwitcher(page);
      await page.getByRole('menuitemradio', { name: 'Acme Help' }).click();
      await expect(
        page.getByTestId('toast').filter({ hasText: 'Switched to Acme Help' }),
      ).toBeVisible();
      await expect(page.getByTestId('workspace-switcher')).toContainText('Acme Help');
    });

    const since = Date.now() - 1000;
    await test.step('invite a new person as Agent', async () => {
      await page.goto('/settings/invites');
      await page.getByLabel('Email address').fill(inviteeEmail);
      await page.getByLabel('Role').selectOption('agent');
      await page.getByRole('button', { name: 'Send invitation' }).click();
      const row = page.locator(`[data-testid="invite-row"][data-email="${inviteeEmail}"]`);
      await expect(row).toContainText('pending');
    });

    await test.step('the invitee creates an account from the email link and lands in the workspace', async () => {
      const token = await mailToken(inviteeEmail, 'invite', since);
      await invitee.goto(`/invite#token=${token}`);
      await expect(
        invitee.getByRole('heading', { level: 1, name: 'Join Acme Help' }),
      ).toBeVisible();
      await invitee.getByLabel('Your name').fill('Ivy Invitee');
      await invitee.getByRole('textbox', { name: 'Choose a password', exact: true }).fill(PASSWORD);
      await invitee.getByRole('button', { name: 'Create account and join' }).click();
      await expect(invitee).toHaveURL(/\/inbox$/);
      await expect(invitee.getByTestId('workspace-switcher')).toContainText('Acme Help');
      await expect(invitee.getByTestId('workspace-switcher')).toContainText('Agent');
    });

    await test.step('the owner sees the invite accepted and changes the role to Viewer', async () => {
      await page.goto('/settings/members');
      const row = page.locator(`[data-testid="member-row"][data-email="${inviteeEmail}"]`);
      await expect(row).toContainText('Ivy Invitee');
      // Browsing the options with the keyboard must not save anything (H2).
      const patches: string[] = [];
      page.on('request', (r) => {
        if (r.method() === 'PATCH') patches.push(r.url());
      });
      const select = row.getByLabel('Role for Ivy Invitee');
      await select.focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await expect(row.getByRole('button', { name: /^Save role/ })).toBeVisible();
      expect(patches).toEqual([]);
      await row.getByRole('button', { name: 'Cancel' }).click();
      await expect(row.getByRole('button', { name: /^Save role/ })).toHaveCount(0);

      // An explicit save; a demotion asks for confirmation first.
      await select.selectOption('viewer');
      expect(patches).toEqual([]);
      await row.getByRole('button', { name: /^Save role/ }).click();
      await confirmDialog(page, 'Make Viewer');
      await expect(
        page.getByTestId('toast').filter({ hasText: 'Ivy Invitee is now Viewer' }),
      ).toBeVisible();
      expect(patches).toHaveLength(1);
      // The owner's own row offers no role control (nobody changes their own role).
      const self = page.locator(`[data-testid="member-row"][data-email="${owner.email}"]`);
      await expect(self.locator('select')).toHaveCount(0);
    });

    await test.step('the viewer gets permission-denied UI, and the API agrees', async () => {
      await invitee.goto('/settings/api-keys');
      await expect(invitee.getByTestId('no-access')).toContainText(
        'Your role in Acme Help is Viewer',
      );
      await invitee.goto('/settings/members');
      await expect(invitee.getByTestId('member-row')).toHaveCount(2);
      await expect(invitee.locator('[data-testid="member-row"] select')).toHaveCount(0);
      await expect(invitee.getByRole('button', { name: /^Remove / })).toHaveCount(0);
      await expect(invitee.getByRole('link', { name: 'Invite people' })).toHaveCount(0);
      await expect(invitee.locator('[data-settings="invites"]')).toContainText('requires Admin');

      const viewer: TestAccount = { ...owner, email: inviteeEmail, displayName: 'Ivy Invitee' };
      const viewerToken = await accessToken(api, viewer);
      const ownerToken = await accessToken(api, owner);
      const ownerMe = await me(api, ownerToken);
      const workspace = ownerMe.workspaces.find((w) => w.name === 'Acme Help');
      expect(workspace).toBeDefined();
      const denied = await api.patch(
        `/api/v1/workspaces/${workspace?.id ?? ''}/members/${ownerMe.user.id}`,
        { headers: { Authorization: `Bearer ${viewerToken}` }, data: { role: 'viewer' } },
      );
      expect([403, 404]).toContain(denied.status());
    });

    await test.step('create an API key: the secret is shown once, works, then stops after revoke', async () => {
      await page.goto('/settings/api-keys');
      await page.getByLabel('Key name').fill('CI bot');
      await page.getByRole('button', { name: 'Create key' }).click();
      // The one-time secret takes focus so nobody misses it (M5).
      await expect(page.locator('#secret-title')).toBeFocused();
      const secret = (await page.getByTestId('api-key-secret-value').textContent())?.trim() ?? '';
      expect(secret).toMatch(/^rs_sk_/);
      await page.getByRole('button', { name: 'Copy secret' }).click();
      await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();

      const ownerToken = await accessToken(api, owner);
      const ws = (await me(api, ownerToken)).workspaces.find((w) => w.name === 'Acme Help');
      const path = `/api/v1/workspaces/${ws?.id ?? ''}`;
      expect(
        (await api.get(path, { headers: { Authorization: `Bearer ${secret}` } })).status(),
      ).toBe(200);

      await page.getByRole('button', { name: 'I have stored it' }).click();
      await expect(page.getByTestId('api-key-secret')).toHaveCount(0);
      await page.reload();
      await expect(page.getByTestId('api-key-secret')).toHaveCount(0);
      const row = page.locator('[data-testid="api-key-row"][data-name="CI bot"]');
      await row.getByRole('button', { name: 'Revoke key CI bot' }).click();
      await confirmDialog(page, 'Revoke key');
      await expect(row).toContainText('Revoked');
      expect(
        (await api.get(path, { headers: { Authorization: `Bearer ${secret}` } })).status(),
      ).toBe(401);
    });

    await test.step('the audit log shows what happened, newest first', async () => {
      await page.goto('/settings/audit');
      const actions = page.getByTestId('audit-row');
      await expect(actions.first()).toHaveAttribute('data-action', 'api_key.revoked');
      await expect(page.locator('[data-action="member.role_changed"]')).toHaveCount(1);
      await expect(page.locator('[data-action="invite.accepted"]')).toHaveCount(1);
    });

    await test.step('the last owner cannot leave', async () => {
      await page.goto('/settings/danger');
      await expect(page.getByTestId('leave-workspace')).toBeDisabled();
      await expect(page.getByText('You are the only owner')).toBeVisible();
    });

    await test.step('sign out from the user menu', async () => {
      await page.getByTestId('user-menu').click();
      await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
      await expect(page).toHaveURL(/\/auth\/login/);
    });
  } finally {
    await inviteeContext.close();
    await api.dispose();
  }
});

test('an existing user signs in to accept an invitation', async ({ page }) => {
  const owner = await createAccount({ displayName: 'Omar Owner', workspaceName: 'Globex Care' });
  const member = await createAccount({ displayName: 'Erin Existing', workspaceName: 'Erin Home' });
  const api = await apiContext();
  try {
    const ownerToken = await accessToken(api, owner);
    const ws = (await me(api, ownerToken)).workspaces[0];
    const since = Date.now() - 1000;
    const created = await api.post(`/api/v1/workspaces/${ws?.id ?? ''}/invites`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
      data: { email: member.email, role: 'agent' },
    });
    expect(created.status(), await created.text()).toBe(201);
    const token = await mailToken(member.email, 'invite', since);

    await page.goto(`/invite#token=${token}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Join Globex Care' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign in to accept' }).click();
    await expect(page).toHaveURL(/\/auth\/login\?returnUrl=%2Finvite/);
    await page.getByLabel('Work email').fill(member.email);
    await page.getByRole('textbox', { name: 'Password', exact: true }).fill(member.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/invite$/);
    await page.getByTestId('accept-invite').click();
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByTestId('workspace-switcher')).toContainText('Globex Care');
    await expect(
      page.getByTestId('toast').filter({ hasText: 'You joined Globex Care' }),
    ).toBeVisible();

    // The link worked once.
    await page.goto(`/invite#token=${token}`);
    await expect(page.getByTestId('invite-invalid')).toBeVisible();
  } finally {
    await api.dispose();
  }
});

test('deleting a workspace needs the exact URL name and the password', async ({ page }) => {
  const owner = await createAccount({ displayName: 'Dana Delete', workspaceName: 'Doomed Desk' });
  await signIn(page, owner);
  await page.goto('/settings/workspace');
  const slug = await page.getByLabel('Workspace URL name').inputValue();
  expect(slug).not.toBe('');

  await page.goto('/settings/danger');
  const form = page.getByTestId('delete-form');
  await form.getByLabel(`Type ${slug} to confirm`).fill('wrong-slug');
  await form.getByRole('textbox', { name: 'Your password', exact: true }).fill(owner.password);
  await form.getByRole('button', { name: 'Delete workspace' }).click();
  await expect(form.getByText(`Type ${slug} exactly to confirm.`)).toBeVisible();

  await form.getByLabel(`Type ${slug} to confirm`).fill(slug);
  await form.getByRole('textbox', { name: 'Your password', exact: true }).fill('wrong-password-9');
  await form.getByRole('button', { name: 'Delete workspace' }).click();
  await confirmDialog(page, 'Delete workspace');
  await expect(form.getByText('The password is not correct.')).toBeVisible();

  await form.getByRole('textbox', { name: 'Your password', exact: true }).fill(owner.password);
  await form.getByRole('button', { name: 'Delete workspace' }).click();
  await confirmDialog(page, 'Delete workspace');
  await expect(page).toHaveURL(/\/workspaces\/new$/);
  await expect(page.getByText('You are not a member of any workspace')).toBeVisible();
});

// Someone with no workspace gets a minimal shell: their account, "Create a workspace", the legal
// pages and signing out. No bell, no event stream, no polling, no link that needs a workspace.
test('with no workspace left the shell is minimal and asks the API for nothing of a workspace', async ({
  page,
}) => {
  const owner = await createAccount({ displayName: 'Mina Minimal', workspaceName: 'Last Desk' });
  await signIn(page, owner);
  await page.goto('/settings/workspace');
  const slug = await page.getByLabel('Workspace URL name').inputValue();
  // In a workspace the bell is there, so its absence below means something.
  await expect(page.getByTestId('notification-bell')).toBeVisible();
  await page.goto('/settings/danger');
  const form = page.getByTestId('delete-form');
  await form.getByLabel(`Type ${slug} to confirm`).fill(slug);
  await form.getByRole('textbox', { name: 'Your password', exact: true }).fill(owner.password);
  await expect(page.getByTestId('notification-bell')).toBeVisible();
  await form.getByRole('button', { name: 'Delete workspace' }).click();
  await confirmDialog(page, 'Delete workspace');
  await expect(page).toHaveURL(/\/workspaces\/new$/);
  // The bell goes with the workspace, without a reload.
  await expect(page.getByTestId('notification-bell')).toHaveCount(0);

  // From here on: no event stream, no notification request, no request to any workspace.
  const forbidden: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (!path.startsWith('/api/')) return;
    if (/\/(events|notifications)(\/|$)/.test(path) || /\/workspaces\/[^/]+/.test(path)) {
      forbidden.push(`${r.method()} ${path}`);
    }
  });

  const sidebar = page.getByTestId('sidebar');
  const minimal = ['Resolve', 'Account', 'Create a workspace'];
  await expect(sidebar.getByRole('link')).toHaveText(minimal);
  await sidebar.getByRole('link', { name: 'Account', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/account$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Account and security' })).toBeVisible();

  // The same on a fresh load, with the browser clock under test control: six minutes pass, more
  // than every polling interval of the shell (counts 60 s, notifications 30 s to 5 min).
  await page.clock.install();
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Account and security' })).toBeVisible();
  await expect(sidebar.getByRole('link')).toHaveText(minimal);
  await expect(sidebar.getByRole('link', { name: 'Resolve' })).toHaveAttribute(
    'href',
    '/settings/account',
  );
  await expect(page.getByTestId('workspace-switcher')).toHaveCount(0);
  await expect(page.getByTestId('notification-bell')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toHaveText('Account');

  await page.getByTestId('user-menu').click();
  await expect(page.getByRole('menuitem')).toHaveText([
    'Account and security',
    'Privacy notice',
    'Terms of service',
    'Sign out',
    'Sign out everywhere',
  ]);
  await page.keyboard.press('Escape');

  // The palette offers the same: nothing under Navigate, no member management.
  await page.getByTestId('search-trigger').click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette.getByRole('option', { name: 'Create workspace' })).toBeVisible();
  await expect(palette.getByRole('option', { name: 'Account and security' })).toBeVisible();
  await expect(palette.getByRole('option', { name: 'Sign out' })).toBeVisible();
  await expect(palette.getByRole('option', { name: /^Go to / })).toHaveCount(0);
  await expect(palette.getByRole('option', { name: 'Manage members' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();

  // "Go to inbox" (G then I) has nowhere to go.
  await page.keyboard.press('g');
  await page.keyboard.press('i');
  await page.clock.fastForward('06:00');
  await expect(page).toHaveURL(/\/settings\/account$/);
  expect(forbidden).toEqual([]);

  // Creating a workspace brings the full shell back, bell included.
  await sidebar.getByRole('link', { name: 'Create a workspace' }).click();
  await expect(page).toHaveURL(/\/workspaces\/new$/);
  expect(forbidden).toEqual([]);
  await page.getByLabel('Workspace name').fill('Second Desk');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByTestId('workspace-switcher')).toContainText('Second Desk');
  await expect(sidebar.getByRole('link', { name: 'Inbox' })).toBeVisible();
  await expect(page.getByTestId('notification-bell')).toBeVisible();
});

// Production QA finding F6: after deleting the only workspace every URL led to /workspaces/new,
// so the account could not be deleted (nor the password changed).
test('someone with no workspace left can still open their account and delete it', async ({
  page,
}) => {
  const owner = await createAccount({ displayName: 'Lena Lastdesk', workspaceName: 'Only Desk' });
  await signIn(page, owner);
  await page.goto('/settings/workspace');
  const slug = await page.getByLabel('Workspace URL name').inputValue();

  await page.goto('/settings/danger');
  const form = page.getByTestId('delete-form');
  await form.getByLabel(`Type ${slug} to confirm`).fill(slug);
  await form.getByRole('textbox', { name: 'Your password', exact: true }).fill(owner.password);
  await form.getByRole('button', { name: 'Delete workspace' }).click();
  await confirmDialog(page, 'Delete workspace');
  await expect(page).toHaveURL(/\/workspaces\/new$/);

  // Pages that work on a workspace still lead to workspace creation.
  await page.goto('/settings/danger');
  await expect(page).toHaveURL(/\/workspaces\/new$/);
  await page.goto('/inbox');
  await expect(page).toHaveURL(/\/workspaces\/new$/);

  // The notice links to the account page, which opens and stays open on a reload.
  await page
    .getByTestId('no-workspace')
    .getByRole('link', { name: 'Account and security' })
    .click();
  await expect(page).toHaveURL(/\/settings\/account$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Account and security' })).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/settings\/account$/);
  const menu = page.getByRole('navigation', { name: 'Settings' });
  await expect(menu.getByRole('link')).toHaveText(['Account and security', 'Create a workspace']);
  await expect(page.getByTestId('session-row').first()).toContainText('This device');
  await expect(page.getByRole('button', { name: 'Change password' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out everywhere' })).toBeVisible();

  // In-app navigation is checked too (not only a page load): the guard also runs between pages
  // of the shell. The minimal shell no longer links to the inbox, so the router is driven the
  // way a stale link or the Back button would: a history entry and a popstate, no page load.
  await page.evaluate(() => {
    (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
    history.pushState(null, '', '/inbox');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page).toHaveURL(/\/workspaces\/new$/);
  expect(
    await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument),
  ).toBe(true);
  await page.getByTestId('no-workspace-account').click();
  await expect(page).toHaveURL(/\/settings\/account$/);

  const section = page.getByTestId('delete-account');
  await section.getByLabel('Your email address').fill(owner.email);
  await section.getByLabel('Your password').fill(owner.password);
  await section.getByTestId('delete-account-submit').click();
  await confirmDialog(page, 'Delete my account');
  await expect(page).toHaveURL(/\/\?account=deleted$/);
  await expect(page.getByTestId('account-deleted')).toContainText('Your account was deleted');
  const login = await page.request.post('/api/v1/auth/login', {
    data: { email: owner.email, password: owner.password },
  });
  expect(login.status()).toBe(401);
});
