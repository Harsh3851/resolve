/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_AI_CONFIG } from '../../src/config/ai-config.js';
import type { LocalEmbeddings } from '../../src/modules/kb/embeddings/local.js';
import {
  API,
  bearer,
  createUser,
  eventually,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import {
  enableAi,
  resetAiTables,
  settleAi,
  TEST_KEY,
  testHttpClient,
} from '../helpers/ai-harness.js';
import { localEmbeddings } from '../helpers/kb-harness.js';
import { startTicketingInstance, type TicketingInstance } from '../helpers/ticketing.js';

/**
 * The test-only replay provider (AI_REPLAY_CASSETTES) end to end, with the REAL local embedding
 * model (same model id and 384 dims as Workers AI in production) and the production similarity
 * floor: a relevant PUBLIC article yields a cited draft from the recorded output; an internal
 * article is never offered for a customer reply, so the same request is "no confident answer".
 * The fixture is the web e2e one (e2e/fixtures/ai-replay/draft.json).
 */
let stores: Stores;
let inst: TicketingInstance;
let model: LocalEmbeddings;

const DRAFT = {
  sentences: [
    { text: 'Hi,', sources: [] },
    {
      text: 'Annual plans can be refunded in full within 14 days of the first payment.',
      sources: [1],
    },
    {
      text: 'To request the refund, go to Settings > Billing > Plan > Cancel subscription and follow the prompts.',
      sources: [1],
    },
    { text: 'We will also refund your shipping costs.', sources: [] },
    { text: 'Let us know if you need any further assistance.', sources: [] },
  ],
  needsHuman: false,
  confidence: 0.9,
  toolCalls: [],
};

const ARTICLE = `# Refund policy

## Refund window and requests

Annual plans can be refunded in full within 14 days of the first payment. Monthly plans are not refundable, but you can cancel at any time. To request the refund, go to Settings > Billing > Plan > Cancel subscription and follow the prompts.`;

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;

async function publish(owner: TestUser, visibility: 'public' | 'internal') {
  const res = await request(inst.app)
    .post(`${ws(owner)}/kb/documents`)
    .set(bearer(owner.accessToken))
    .send({ title: 'Refund policy', body: ARTICLE, status: 'published', visibility });
  expect(res.status).toBe(201);
  await eventually(async () => {
    await settleAi(inst);
    const d = await request(inst.app)
      .get(`${ws(owner)}/kb/documents/${res.body.document.id as string}`)
      .set(bearer(owner.accessToken));
    return d.body.index?.state === 'ready';
  }, 120_000);
  // Policy claims need an admin-verified article (final check R1).
  await request(inst.app)
    .put(`${ws(owner)}/ai/verified-documents/${res.body.document.id as string}`)
    .set(bearer(owner.accessToken))
    .expect(200);
}

async function draftFor(owner: TestUser) {
  const t = await request(inst.app)
    .post(`${ws(owner)}/tickets`)
    .set(bearer(owner.accessToken))
    .send({
      subject: 'Can I get a refund?',
      customer: { email: 'customer@example.com', name: 'Casey Customer' },
      text: 'I bought the annual plan last week. Can I get a full refund of the annual plan?',
    });
  expect(t.status).toBe(201);
  await request(inst.app)
    .post(`${ws(owner)}/tickets/${t.body.id as string}/ai/drafts`)
    .set(bearer(owner.accessToken))
    .expect(202);
  await settleAi(inst);
  const ai = await request(inst.app)
    .get(`${ws(owner)}/tickets/${t.body.id as string}/ai`)
    .set(bearer(owner.accessToken));
  return ai.body.drafts[0];
}

beforeAll(async () => {
  stores = await startStores();
  model = localEmbeddings();
  const dir = mkdtempSync(join(tmpdir(), 'ai-replay-'));
  writeFileSync(join(dir, 'draft.json'), JSON.stringify(DRAFT));
  inst = startTicketingInstance(stores, {
    kb: { embeddings: model },
    ai: {
      config: { ...DEFAULT_AI_CONFIG, replayDir: dir },
      encryptionKeys: [TEST_KEY],
      http: testHttpClient(),
    },
  });
  await resetDatabase(stores.db);
  await resetAiTables(stores);
}, 180_000);

afterAll(async () => {
  await inst.api.stop();
  await model.close();
  await stopStores(stores);
});

describe('replayed drafts with real retrieval', () => {
  it('cites a relevant public article and holds back the unsupported promise', async () => {
    const owner = await createUser(inst);
    await enableAi(inst, owner, { draftsEnabled: false, autoTriage: false });
    await publish(owner, 'public');
    const draft = await draftFor(owner);
    expect(draft).toMatchObject({ noConfidentAnswer: false, provider: 'groq', model: 'replay' });
    expect(draft.citations.length).toBeGreaterThan(0);
    expect(draft.body).toContain('within 14 days of the first payment [1].');
    expect(draft.body).toContain('Cancel subscription and follow the prompts [1].');
    expect(draft.issues.map((i: any) => i.text)).toEqual([
      'We will also refund your shipping costs.',
    ]);
    expect(draft.needsReview).toBe(true);
  }, 180_000);

  it('never offers an internal article for a customer reply', async () => {
    const owner = await createUser(inst);
    await enableAi(inst, owner, { draftsEnabled: false, autoTriage: false });
    await publish(owner, 'internal');
    const draft = await draftFor(owner);
    expect(draft).toMatchObject({ noConfidentAnswer: true, citations: [], provider: null });
  }, 180_000);
});
