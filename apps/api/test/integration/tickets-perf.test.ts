import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ticketingModels } from '../../src/infra/mongo/models/ticketing.js';
import { ensureIndexes } from '../../src/infra/mongo/indexes.js';
import { runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import {
  API,
  bearer,
  createUser,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { startTicketingInstance, type TicketingInstance } from '../helpers/ticketing.js';

/**
 * PLAN Phase 3 acceptance: list p95 within budget (ARCHITECTURE 15: < 250 ms) on a 10 k seed.
 * A wall-clock budget is load-sensitive, so it runs in the nightly workflow
 * (`RUN_TIMING_TESTS=1`, .github/workflows/nightly.yml), not on every PR (Phase 8).
 */
const TIMING = process.env['RUN_TIMING_TESTS'] === '1';
let stores: Stores;
let inst: TicketingInstance;
let owner: TestUser;
const N = 10_000;

beforeAll(async () => {
  if (!TIMING) return;
  stores = await startStores();
  inst = startTicketingInstance(stores);
  await resetDatabase(stores.db);
  owner = await createUser(inst);
  const models = ticketingModels(stores.mongo.connection);
  await ensureIndexes(stores.mongo.connection, Object.values(models) as never[]);
  const ws = toWorkspaceId(owner.workspaceId);
  const base = Date.now() - N * 60_000;
  const statuses = ['open', 'pending', 'resolved', 'closed'] as const;
  const priorities = ['low', 'normal', 'high', 'urgent'] as const;
  const docs = Array.from({ length: N }, (_, i) => {
    const at = new Date(base + i * 60_000);
    return {
      workspaceId: owner.workspaceId,
      number: i + 1,
      subject: `Ticket ${String(i)} about ${i % 7 === 0 ? 'refund' : 'shipping'}`,
      status: statuses[i % 4],
      priority: priorities[i % 4],
      category: null,
      sentiment: null,
      aiStatus: null,
      channel: 'email',
      channelId: null,
      customer: {
        id: new mongoose.Types.ObjectId(),
        email: `c${String(i % 500)}@example.com`,
        name: null,
      },
      assigneeId: null,
      tags: i % 3 === 0 ? ['vip'] : [],
      sla: {
        firstResponseDueAt: null,
        resolutionDueAt: null,
        firstResponseBreachedAt: null,
        resolutionBreachedAt: null,
      },
      slaDueAt: null,
      slaBreached: false,
      firstResponseAt: null,
      resolvedAt: null,
      closedAt: null,
      lastMessageAt: at,
      counts: { inbound: 1, outbound: 0, notes: 0 },
      mergedIntoId: null,
      replyToken: new mongoose.Types.ObjectId().toHexString(),
      createdAt: at,
      updatedAt: at,
    };
  });
  await runInTenant({ workspaceId: ws }, async () => {
    for (let i = 0; i < docs.length; i += 2_000) {
      await models.tickets.insertMany(docs.slice(i, i + 2_000), { lean: true });
    }
  });
}, 180_000);

afterAll(async () => {
  if (!TIMING) return;
  await inst.api.stop();
  await stopStores(stores);
});

describe.runIf(TIMING)('ticket list performance (10 k tickets)', () => {
  it('serves board, filter, search and deep-page queries with p95 < 250 ms', async () => {
    const queries = [
      'limit=50',
      'status=open,pending&limit=50',
      'priority=urgent&limit=50',
      'tag=vip&limit=50',
      'customerEmail=c42@example.com',
      'q=refund&limit=50',
      'sort=createdAt&order=asc&limit=50',
    ];
    const timings: number[] = [];
    let cursor: string | null = null;
    for (let round = 0; round < 6; round++) {
      for (const q of queries) {
        const started = performance.now();
        const res = await request(inst.app)
          .get(`${API}/workspaces/${owner.workspaceId}/tickets?${q}`)
          .set(bearer(owner.accessToken));
        timings.push(performance.now() - started);
        expect(res.status).toBe(200);
      }
      const started = performance.now();
      const page: request.Response = await request(inst.app)
        .get(
          `${API}/workspaces/${owner.workspaceId}/tickets?limit=100${cursor ? `&cursor=${cursor}` : ''}`,
        )
        .set(bearer(owner.accessToken));
      timings.push(performance.now() - started);
      cursor = (page.body as { nextCursor: string | null }).nextCursor;
    }
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.floor(timings.length * 0.95)] ?? Infinity;
    expect(p95).toBeLessThan(250);
  });
});
