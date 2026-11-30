import { expect } from '@playwright/test';
import { randomIp } from './identity.js';
import { type Desk, bearer } from './ticketing.js';

/**
 * Creates a ticket the way customers do: an email through a Postmark webhook channel. Without
 * an SPF pass the sender is unverified, which drives the unverified-sender paths; `verified`
 * adds Postmark's SPF pass (an authenticated sender, e.g. for CSAT surveys).
 */
export async function inboundTicket(
  desk: Desk,
  mail: { subject: string; text: string; from?: string; inReplyTo?: string; verified?: boolean },
): Promise<{ id: string; number: number; messageId: string }> {
  const channel = await desk.api.post(`/api/v1/workspaces/${desk.workspaceId}/channels`, {
    headers: bearer(desk),
    data: { name: `Inbound ${Date.now().toString(36)}`, webhookProvider: 'postmark' },
  });
  expect(channel.status(), await channel.text()).toBe(201);
  const { secrets } = (await channel.json()) as {
    secrets: { webhookUrl: string; basicAuth: { username: string; password: string } };
  };
  const from = mail.from ?? `e2e-inbound-${Date.now().toString(36)}@example.com`;
  const messageId = `<pm-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com>`;
  const res = await desk.api.post(new URL(secrets.webhookUrl).pathname, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${secrets.basicAuth.username}:${secrets.basicAuth.password}`).toString('base64')}`,
      'X-Forwarded-For': randomIp(),
    },
    data: {
      MessageID: `pm-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      From: from,
      FromFull: { Email: from, Name: 'Sam Customer' },
      To: 'support@example.com',
      Subject: mail.subject,
      TextBody: mail.text,
      Headers: [
        { Name: 'Message-ID', Value: messageId },
        ...(mail.inReplyTo ? [{ Name: 'In-Reply-To', Value: mail.inReplyTo }] : []),
        // Postmark's own SPF verdict, aligned with the From domain: an authenticated sender.
        ...(mail.verified
          ? [
              {
                Name: 'Received-SPF',
                Value: `pass (resolve-e2e) envelope-from=<${from}>; client-ip=192.0.2.1`,
              },
            ]
          : []),
      ],
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  let ticket: { id: string; number: number } | undefined;
  await expect
    .poll(async () => {
      const list = await desk.api.get(`/api/v1/workspaces/${desk.workspaceId}/tickets`, {
        headers: bearer(desk),
        params: { q: mail.subject.slice(0, 60), status: 'open,pending,resolved,closed' },
      });
      ticket = (
        (await list.json()) as { tickets: { id: string; number: number; subject: string }[] }
      ).tickets.find((t) => t.subject === mail.subject);
      return ticket?.id ?? null;
    })
    .not.toBeNull();
  return { ...(ticket ?? { id: '', number: 0 }), messageId };
}
