import { expect } from '@playwright/test';
import { type Desk, bearer } from './ticketing.js';

/** The e2e help article; its passages match the replayed AI draft (fixtures/ai-replay). */
export const REFUND_ARTICLE = `# Refund policy

## Refund window

Annual plans can be refunded in full within 14 days of the first payment. Monthly plans are not refundable, but you can cancel at any time.

## How to request a refund

To request the refund, go to Settings > Billing > Plan > Cancel subscription and follow the prompts.`;

/** Creates the published, public refund article through the API and waits until it is searchable. */
export async function publishRefundArticle(desk: Desk): Promise<{ id: string; chunkId: string }> {
  const base = `/api/v1/workspaces/${desk.workspaceId}/kb/documents`;
  const created = await desk.api.post(base, {
    headers: bearer(desk),
    // Public: drafts for customer replies only cite public articles (internal ones are never offered).
    data: {
      title: 'Refund policy',
      body: REFUND_ARTICLE,
      status: 'published',
      visibility: 'public',
    },
  });
  expect([200, 201], await created.text()).toContain(created.status());
  const id = ((await created.json()) as { document: { id: string } }).document.id;
  let chunkId = '';
  await expect
    .poll(
      async () => {
        const res = await desk.api.get(`${base}/${id}/chunks`, { headers: bearer(desk) });
        const { chunks } = (await res.json()) as { chunks: { id: string; text: string }[] };
        chunkId = chunks.find((c) => c.text.includes('14 days'))?.id ?? '';
        return chunkId;
      },
      { message: 'waiting for the article to be indexed', timeout: 150_000 },
    )
    .not.toBe('');
  return { id, chunkId };
}
