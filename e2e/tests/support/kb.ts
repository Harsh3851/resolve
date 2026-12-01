import { expect } from '@playwright/test';
import { type Desk, bearer } from './ticketing.js';

/** The e2e help article; its passages match the replayed AI draft (fixtures/ai-replay). */
export const REFUND_ARTICLE = `# Refund policy

## Refund window

Annual plans can be refunded in full within 14 days of the first payment. Monthly plans are not refundable, but you can cancel at any time.

## How to request a refund

To request the refund, go to Settings > Billing > Plan > Cancel subscription and follow the prompts.`;

/** Creates the published, public refund article through the API and waits until it is searchable. */
/**
 * Publishes the public refund article and waits until it is indexed. `verified` (default) also
 * marks it "verified policy", as an admin would: since the Phase 5 final check, refund and
 * timeline claims cite only verified articles without being held back.
 */
export async function publishRefundArticle(
  desk: Desk,
  options: { verified?: boolean } = {},
): Promise<{ id: string; chunkId: string }> {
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
  if (options.verified ?? true) await verifyArticle(desk, id);
  return { id, chunkId };
}

/** Marks a KB article "verified policy" at its current version (owner/admin API). */
export async function verifyArticle(desk: Desk, documentId: string): Promise<void> {
  const res = await desk.api.put(
    `/api/v1/workspaces/${desk.workspaceId}/ai/verified-documents/${documentId}`,
    { headers: bearer(desk) },
  );
  expect(res.status(), await res.text()).toBe(200);
}
