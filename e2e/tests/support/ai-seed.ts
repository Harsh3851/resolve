import { expect } from '@playwright/test';
import { ObjectId } from 'mongodb';
import { withTestMongo } from './test-database.js';
import { type Desk, bearer } from './ticketing.js';

/*
 * AI helpers for web e2e. Model output comes from the API's test-only replay provider
 * (AI_REPLAY_CASSETTES = e2e/fixtures/ai-replay), so triage, drafting, grounding, tool
 * proposals and ai.* events run through the real code. The only direct write is
 * `setAiStatus`, for the AI-down state that replay cannot produce.
 */

/** Turns AI on through the real API (consent included). Automation is off unless asked. */
export async function enableAi(
  desk: Desk,
  options: { autoTriage?: boolean; draftsEnabled?: boolean } = {},
): Promise<void> {
  const url = `/api/v1/workspaces/${desk.workspaceId}/ai/settings`;
  const current = await desk.api.get(url, { headers: bearer(desk) });
  expect(current.status(), await current.text()).toBe(200);
  const { currentConsentVersion } = (await current.json()) as { currentConsentVersion: string };
  const res = await desk.api.patch(url, {
    headers: bearer(desk),
    data: {
      enabled: true,
      consentVersion: currentConsentVersion,
      autoTriage: options.autoTriage ?? false,
      draftsEnabled: options.draftsEnabled ?? false,
      toolsEnabled: true,
    },
  });
  expect(res.status(), await res.text()).toBe(200);
}

/** Marks the ticket's AI as unavailable (providers down), as the AI job does. */
export async function setAiStatus(ticketId: string, aiStatus: string): Promise<void> {
  await withTestMongo(async (db) => {
    await db
      .collection('tickets')
      .updateOne({ _id: new ObjectId(ticketId) }, { $set: { aiStatus } });
  });
}
