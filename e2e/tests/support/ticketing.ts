import { type APIRequestContext, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import {
  MAIL_OUTBOX,
  PASSWORD,
  type TestAccount,
  accessToken,
  apiContext,
  mailToken,
  uniqueEmail,
} from './identity.js';

/** Phase 3 setup through the real API: tickets, members with roles, outbox reads. */
export interface Desk {
  readonly api: APIRequestContext;
  readonly token: string;
  readonly workspaceId: string;
  readonly userId: string;
}

export interface CreatedTicket {
  readonly id: string;
  readonly number: number;
  readonly subject: string;
}

export async function openDesk(owner: TestAccount): Promise<Desk> {
  const api = await apiContext();
  const token = await accessToken(api, owner);
  const auth = { Authorization: `Bearer ${token}` };
  const me = await api.get('/api/v1/auth/me', { headers: auth });
  expect(me.status(), await me.text()).toBe(200);
  const body = (await me.json()) as { user: { id: string }; workspaces: { id: string }[] };
  const user = body.user;
  const workspaceId = body.workspaces[0]?.id ?? '';
  expect(workspaceId, 'the sign-up workspace').not.toBe('');
  return { api, token, workspaceId, userId: user.id };
}

export function bearer(desk: Desk): Record<string, string> {
  return { Authorization: `Bearer ${desk.token}` };
}

export async function createTicket(
  desk: Desk,
  overrides: Partial<{
    subject: string;
    email: string;
    name: string;
    text: string;
    priority: 'low' | 'normal' | 'high' | 'urgent';
    tags: string[];
  }> = {},
): Promise<CreatedTicket> {
  const subject = overrides.subject ?? `Cannot export invoices ${Date.now().toString(36)}`;
  const res = await desk.api.post(`/api/v1/workspaces/${desk.workspaceId}/tickets`, {
    headers: bearer(desk),
    data: {
      subject,
      customer: {
        email: overrides.email ?? uniqueEmail('customer'),
        ...(overrides.name ? { name: overrides.name } : {}),
      },
      text: overrides.text ?? 'The export button spins forever since this morning.',
      priority: overrides.priority ?? 'normal',
      tags: overrides.tags ?? [],
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const t = (await res.json()) as CreatedTicket;
  return { id: t.id, number: t.number, subject };
}

export async function getTicket(desk: Desk, id: string): Promise<Record<string, unknown>> {
  const res = await desk.api.get(`/api/v1/workspaces/${desk.workspaceId}/tickets/${id}`, {
    headers: bearer(desk),
  });
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { ticket: Record<string, unknown> }).ticket;
}

/** Invites a new person with `role` and creates their account from the emailed link. */
export async function addMember(
  desk: Desk,
  role: 'admin' | 'agent' | 'viewer',
  displayName: string,
): Promise<TestAccount> {
  const email = uniqueEmail(role);
  const since = Date.now() - 1000;
  const invite = await desk.api.post(`/api/v1/workspaces/${desk.workspaceId}/invites`, {
    headers: bearer(desk),
    data: { email, role },
  });
  expect(invite.status(), await invite.text()).toBe(201);
  const token = await mailToken(email, 'invite', since);
  const accepted = await desk.api.post('/api/v1/invites/accept-new', {
    data: { token, displayName, password: PASSWORD },
  });
  expect(accepted.status(), await accepted.text()).toBe(201);
  return { email, password: PASSWORD, displayName, workspaceName: '' };
}

interface OutboxMail {
  readonly tag: string;
  readonly to: string;
  readonly text: string;
  readonly at: string;
}

export async function outbox(): Promise<OutboxMail[]> {
  try {
    const raw = await readFile(MAIL_OUTBOX, 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as OutboxMail);
  } catch {
    return [];
  }
}

/** Waits until a mail of `tag` to `to` containing `text` is in the outbox. */
export async function expectMail(tag: string, to: string, text: string): Promise<void> {
  await expect
    .poll(
      async () =>
        (await outbox()).some((m) => m.tag === tag && m.to === to && m.text.includes(text)),
      { message: `waiting for a ${tag} email to ${to}`, timeout: 30_000 },
    )
    .toBe(true);
}
