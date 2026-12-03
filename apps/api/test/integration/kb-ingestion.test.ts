/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  JobQueue,
  LeaseLostError,
  PermanentJobError,
  type JobDoc,
} from '../../src/infra/jobs/queue.js';
import { JobRunner, type JobContext } from '../../src/infra/jobs/runner.js';
import {
  runAsSystem,
  runInTenant,
  toWorkspaceId,
  type WorkspaceId,
} from '../../src/infra/tenancy/context.js';
import {
  EMBEDDING_DIMENSIONS,
  type EmbeddingProvider,
} from '../../src/modules/kb/embeddings/provider.js';
import { kbPlatformSystemRepository } from '../../src/modules/kb/system-repository.js';
import { createIngestHandler, KB_INGEST_JOB } from '../../src/modules/kb/ingest/pipeline.js';
import {
  API,
  bearer,
  createUser,
  eventually,
  startInstance,
  startStores,
  stopStores,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { silentLogger } from '../helpers/test-app.js';
import { ControlledEmbeddings, HashEmbeddings, unavailable } from '../helpers/kb-harness.js';

/**
 * Ingestion robustness: provider failures with retries and the dead-letter state, the chunk
 * budget, model mismatch and re-embedding, lease fencing, concurrent and superseded runs,
 * the dimension guard, PII minimisation of ticket queries and per-workspace job fairness.
 */
let stores: Stores;
let inst: Instance;
let emb: ControlledEmbeddings;
let queue: JobQueue;
let owner: TestUser;
let ws: WorkspaceId;

const kb = (id: string) => `${API}/workspaces/${id}/kb`;
const MAX_CHUNKS = 6;

async function create(
  t: TestUser,
  title: string,
  body: string,
  status = 'published',
): Promise<string> {
  const res = await request(inst.app)
    .post(`${kb(t.workspaceId)}/documents`)
    .set(bearer(t.accessToken))
    .send({ title, body, status });
  if (res.status !== 201) throw new Error(`create failed ${String(res.status)} ${res.text}`);
  return res.body.document.id as string;
}

async function docOf(t: TestUser, id: string): Promise<any> {
  return (
    await request(inst.app)
      .get(`${kb(t.workspaceId)}/documents/${id}`)
      .set(bearer(t.accessToken))
  ).body;
}

async function waitState(
  t: TestUser,
  id: string,
  states: string[],
  timeout = 20_000,
): Promise<any> {
  let doc: any;
  await eventually(async () => {
    doc = await docOf(t, id);
    return states.includes(doc.index?.state);
  }, timeout);
  return doc;
}

const inWs = <T>(fn: () => Promise<T>) => runInTenant({ workspaceId: ws }, fn);

/** New content version written straight through the repository (no job is queued). */
async function bumpWithoutJob(id: string, body: string): Promise<number> {
  const repo = inst.api.kb.repo;
  return inWs(() =>
    repo.transaction(async (session) => {
      const cur = await repo.findDocument(ws, id, session);
      if (!cur) throw new Error('missing document');
      const d = await repo.updateDocumentIfVersion(
        ws,
        id,
        cur.version,
        { body, 'index.state': 'queued' },
        true,
        session,
      );
      if (!d) throw new Error('version race');
      return d.version;
    }),
  );
}

beforeAll(async () => {
  stores = await startStores();
  emb = new ControlledEmbeddings(new HashEmbeddings());
  queue = new JobQueue(stores.mongo.connection, {
    retryPolicies: { [KB_INGEST_JOB]: { baseMs: 20, capMs: 40 } },
  });
  inst = startInstance(stores, {
    // KB-only runner on a queue with fast retries; the ticketing runner stays off so it never
    // claims KB jobs.
    ticketing: { runJobs: false },
    kb: {
      embeddings: emb,
      // This file drives ingestion; the realtime outbox sink is covered by the Phase 3 suites.
      events: { publish: () => Promise.resolve() },
      queue,
      runnerOptions: { pollMs: 25 },
      config: {
        embeddings: {
          provider: 'local',
          fallback: 'none',
          cloudflare: null,
          modelCacheDir: null,
          allowModelDownload: false,
          timeoutMs: 1_000,
          batchSize: 8,
          maxRequestsPerMinute: 1_000,
        },
        vectorCacheBytes: 8 * 1024 * 1024,
        maxChunksPerWorkspace: MAX_CHUNKS,
        dailyEmbeddingQuota: 20_000,
        jobsConcurrency: 4,
      },
    },
  });
  owner = await createUser(inst);
  ws = toWorkspaceId(owner.workspaceId);
}, 120_000);

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('provider failures, retries and the dead letter', () => {
  it('retries while the provider is down, then marks the document failed with a clear error', async () => {
    emb.failWith = unavailable();
    const id = await create(owner, 'Outage', '# Outage\n\nThe provider is down.');
    const failed = await waitState(owner, id, ['failed']);
    expect(failed.index.error).toBe('provider down (test)');
    expect(failed.index.attempts).toBe(5);
    expect(failed.index.indexedVersion).toBeNull();
    // The document is marked failed just before the runner records the job as dead.
    const found: { dead: JobDoc | null } = { dead: null };
    await eventually(async () => {
      found.dead = await runAsSystem('test', () =>
        queue.model
          .findOne({ workspaceId: owner.workspaceId, type: KB_INGEST_JOB, status: 'dead' })
          .lean<JobDoc>(),
      );
      return found.dead !== null;
    }, 10_000);
    expect(found.dead?.attempts).toBe(5);
    expect(found.dead?.lastError).toContain('provider down');

    // Search degrades to text-only instead of failing.
    const s = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'provider' })
      .set(bearer(owner.accessToken));
    expect(s.status).toBe(200);
    expect(s.body.degraded).toBe(true);
    // The Phase 5 entry point never treats degraded (unfloored) hits as confident (M6).
    const r = await inst.api.kb.search.retrieveForTicket(ws, { text: 'provider down' });
    expect(r.degraded).toBe(true);
    expect(r.noConfidentMatch).toBe(true);

    // Recovery: the provider is back and a re-index (backfill of failed documents) succeeds.
    emb.failWith = null;
    const re = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/reindex`)
      .set(bearer(owner.accessToken))
      .send({ scope: 'stale' });
    expect(re.body.queued).toBe(1);
    const ready = await waitState(owner, id, ['ready']);
    expect(ready.index).toMatchObject({ indexedVersion: 1, error: null });
  });

  it('a provider returning vectors of the wrong dimension never reaches storage', async () => {
    const bad: EmbeddingProvider = {
      name: 'bad',
      model: emb.model,
      dimensions: EMBEDDING_DIMENSIONS,
      embed: (texts) => Promise.resolve(texts.map(() => new Float32Array(383).fill(0.1))),
      circuitState: () => 'closed',
      close: () => Promise.resolve(),
    };
    const id = await create(owner, 'Dims', '# Dims\n\nA dimension mismatch guard test.');
    await waitState(owner, id, ['ready']);
    const handler = createIngestHandler({
      connection: stores.mongo.connection,
      repo: inst.api.kb.repo,
      embeddings: bad,
      events: { publish: () => Promise.resolve() },
      logger: silentLogger,
      maxChunksPerWorkspace: 100,
    });
    const version = await bumpWithoutJob(id, '# Dims\n\nChanged text that needs a new embedding.');
    await expect(
      inWs(() => handler(jobContext({ documentId: id, version }, { final: true }))),
    ).rejects.toThrow(/384-dimensional/);
    const after = await docOf(owner, id);
    expect(after.index.state).toBe('failed');
    expect(after.index.error).toMatch(/384-dimensional/);
    const dims = await inWs(() =>
      inst.api.kb.repo.m.chunks.distinct('dims', { workspaceId: ws, documentId: id }),
    );
    expect(dims).toEqual([384]);
  });
});

function jobContext(
  payload: Record<string, unknown>,
  opts: { final?: boolean; assertLease?: () => Promise<void>; attempt?: number } = {},
): JobContext {
  return {
    id: 'test-job',
    type: KB_INGEST_JOB,
    workspaceId: ws,
    payload,
    attempt: opts.attempt ?? 1,
    maxAttempts: 5,
    finalAttempt: opts.final ?? false,
    signal: new AbortController().signal,
    assertLease: opts.assertLease ?? (() => Promise.resolve()),
  };
}

describe('fencing, concurrency and superseded runs', () => {
  const handler = () =>
    createIngestHandler({
      connection: stores.mongo.connection,
      repo: inst.api.kb.repo,
      embeddings: emb,
      events: { publish: () => Promise.resolve() },
      logger: silentLogger,
      maxChunksPerWorkspace: 100,
    });

  it('a worker that lost its lease cannot make its result live', async () => {
    await inst.api.kb.runner.idle();
    const id = await inWs(async () => {
      const res = await request(inst.app)
        .post(`${kb(owner.workspaceId)}/documents`)
        .set(bearer(owner.accessToken))
        .send({ title: 'Fenced', body: '# Fenced\n\nLease fencing protects the flip.' });
      return res.body.document.id as string;
    });
    await waitState(owner, id, ['ready']);
    const before = await docOf(owner, id);
    // A new version whose ingestion runs by hand with a lost lease.
    const patched = {
      body: { version: await bumpWithoutJob(id, '# Fenced\n\nChanged after the lease was lost.') },
    };
    await expect(
      inWs(() =>
        handler()(
          jobContext(
            { documentId: id, version: patched.body.version },
            { assertLease: () => Promise.reject(new LeaseLostError('test-job')) },
          ),
        ),
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const after = await docOf(owner, id);
    expect(after.index.indexedVersion).toBe(before.version); // still the old version
    expect(after.index.state).not.toBe('ready');
    // The legitimate owner of the lease then completes it.
    await inWs(() => handler()(jobContext({ documentId: id, version: patched.body.version })));
    expect((await docOf(owner, id)).index).toMatchObject({
      state: 'ready',
      indexedVersion: patched.body.version,
    });
  });

  it('two simultaneous runs of the same version end in one consistent index', async () => {
    const id = await create(owner, 'Twice', '# Twice\n\nRun me twice at the same time.');
    await waitState(owner, id, ['ready']);
    const doc = await docOf(owner, id);
    await Promise.all([
      inWs(() => handler()(jobContext({ documentId: id, version: doc.version, force: true }))),
      inWs(() => handler()(jobContext({ documentId: id, version: doc.version, force: true }))),
    ]);
    const chunks = await inWs(() =>
      inst.api.kb.repo.m.chunks.countDocuments({ workspaceId: ws, documentId: id }),
    );
    const after = await docOf(owner, id);
    expect(after.index.state).toBe('ready');
    expect(chunks).toBe(after.index.chunkCount);
  });

  it('an edit during ingestion supersedes the running version without orphans', async () => {
    emb.delayMs = 300;
    try {
      const id = await create(owner, 'Moving target', '# Moving\n\nFirst version text.');
      await eventually(async () => (await docOf(owner, id)).index.state === 'processing', 10_000);
      const res = await request(inst.app)
        .patch(`${kb(owner.workspaceId)}/documents/${id}`)
        .set(bearer(owner.accessToken))
        .send({ version: 1, body: '# Moving\n\nSecond version text.' });
      expect(res.status).toBe(200);
      emb.delayMs = 0;
      await eventually(async () => {
        const d = await docOf(owner, id);
        return d.index.state === 'ready' && d.index.indexedVersion === 2;
      }, 20_000);
      await inst.api.kb.runner.idle();
      const versions = await inWs(() =>
        inst.api.kb.repo.m.chunks.distinct('docVersion', { workspaceId: ws, documentId: id }),
      );
      expect(versions).toEqual([2]);
    } finally {
      emb.delayMs = 0;
    }
  });

  it('a delete during ingestion leaves no chunks behind', async () => {
    emb.delayMs = 300;
    try {
      const id = await create(owner, 'Short lived', '# Short\n\nDeleted while indexing.');
      await eventually(async () => (await docOf(owner, id)).index?.state === 'processing', 10_000);
      const del = await request(inst.app)
        .delete(`${kb(owner.workspaceId)}/documents/${id}`)
        .set(bearer(owner.accessToken));
      expect(del.status).toBe(204);
      emb.delayMs = 0;
      await inst.api.kb.runner.idle();
      const left = await inWs(() =>
        inst.api.kb.repo.m.chunks.countDocuments({ workspaceId: ws, documentId: id }),
      );
      expect(left).toBe(0);
    } finally {
      emb.delayMs = 0;
    }
  });
});

describe('a run that loses the flip never deletes live chunks (review M1) and the daily quota (M7)', () => {
  it('a forced re-index of the live version that loses to an edit keeps the live chunks', async () => {
    const id = await create(owner, 'Live keeper', '# Live\n\nThese chunks are live.');
    await waitState(owner, id, ['ready']);
    await inst.api.kb.runner.idle();
    const handler = createIngestHandler({
      connection: stores.mongo.connection,
      repo: inst.api.kb.repo,
      embeddings: emb,
      // The edit lands while the forced re-index of v1 runs (after it started, before its flip).
      events: {
        publish: async (_ws, event) => {
          if (event.action === 'index_started')
            await bumpWithoutJob(id, '# Live\n\nAn edit arrives.');
        },
      },
      logger: silentLogger,
      maxChunksPerWorkspace: 100,
    });
    await inWs(() => handler(jobContext({ documentId: id, version: 1, force: true })));
    const doc = await docOf(owner, id);
    expect(doc.version).toBe(2);
    expect(doc.index.indexedVersion).toBe(1);
    const live = await inWs(() =>
      inst.api.kb.repo.m.chunks.countDocuments({ workspaceId: ws, documentId: id, docVersion: 1 }),
    );
    expect(live).toBe(doc.index.chunkCount);
    expect(live).toBeGreaterThan(0);
  });

  it('refuses to embed beyond the per-workspace daily quota with a clear, permanent error', async () => {
    const t = await createUser(inst);
    const tws = toWorkspaceId(t.workspaceId);
    const body = Array.from(
      { length: 4 },
      (_, i) => `## Part ${String(i)}\n\nQuota text ${String(i)}.`,
    ).join('\n\n');
    const id = await create(t, 'Quota', `# Quota\n\n${body}`);
    await waitState(t, id, ['ready', 'failed']);
    const version = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.transaction(async (session) => {
        const d = await inst.api.kb.repo.updateDocumentIfVersion(
          tws,
          id,
          1,
          { body: `# Quota\n\n${body} changed`, title: 'Quota 2' },
          true,
          session,
        );
        return d?.version ?? 0;
      }),
    );
    const handler = createIngestHandler({
      connection: stores.mongo.connection,
      repo: inst.api.kb.repo,
      embeddings: emb,
      events: { publish: () => Promise.resolve() },
      logger: silentLogger,
      maxChunksPerWorkspace: 100,
      dailyEmbeddingQuota: 1,
    });
    const err = await runInTenant({ workspaceId: tws }, () =>
      handler({ ...jobContext({ documentId: id, version }), workspaceId: tws, finalAttempt: true }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermanentJobError);
    expect((err as Error).message).toMatch(/Daily embedding quota reached \(1 chunks/);
    const status = await request(inst.app)
      .get(`${kb(t.workspaceId)}/status`)
      .set(bearer(t.accessToken));
    expect(status.body.embeddings.dailyQuota.limit).toBe(20_000);
  });

  it('refuses to embed beyond the platform-wide daily cap and gives the workspace its units back (RS-H2)', async () => {
    const t = await createUser(inst);
    const tws = toWorkspaceId(t.workspaceId);
    const body = Array.from(
      { length: 3 },
      (_, i) => `## Part ${String(i)}\n\nPlatform cap text ${String(i)} ${t.workspaceId}.`,
    ).join('\n\n');
    const id = await create(t, 'Platform cap', `# Platform cap\n\n${body}`);
    await waitState(t, id, ['ready', 'failed']);
    const version = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.transaction(async (session) => {
        const d = await inst.api.kb.repo.updateDocumentIfVersion(
          tws,
          id,
          1,
          { body: `# Platform cap\n\n${body} with new words`, title: 'Platform cap 2' },
          true,
          session,
        );
        return d?.version ?? 0;
      }),
    );
    const before = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.embeddingUsage(tws),
    );
    // Whatever the platform already used today, the cap is now below it.
    const used = await kbPlatformSystemRepository.usage(stores.mongo.connection);
    const handler = createIngestHandler({
      connection: stores.mongo.connection,
      repo: inst.api.kb.repo,
      embeddings: emb,
      events: { publish: () => Promise.resolve() },
      logger: silentLogger,
      maxChunksPerWorkspace: 100,
      platformDailyEmbeddings: used,
    });
    const err = await runInTenant({ workspaceId: tws }, () =>
      handler({ ...jobContext({ documentId: id, version }), workspaceId: tws, finalAttempt: true }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermanentJobError);
    expect((err as Error).message).toMatch(/platform reached its daily embedding allowance/);
    const after = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.embeddingUsage(tws),
    );
    expect(after).toBe(before);
  });

  it('caps all the workspaces of one owner account together, and a refusal gives units back (owner slice)', async () => {
    const t = await createUser(inst);
    const tws = toWorkspaceId(t.workspaceId);
    const owner = `owner-slice-${t.workspaceId}`;
    const body = Array.from(
      { length: 3 },
      (_, i) => `## Part ${String(i)}\n\nOwner slice text ${String(i)} ${t.workspaceId}.`,
    ).join('\n\n');
    const id = await create(t, 'Owner slice', `# Owner slice\n\n${body}`);
    await waitState(t, id, ['ready', 'failed']);
    const version = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.transaction(async (session) => {
        const d = await inst.api.kb.repo.updateDocumentIfVersion(
          tws,
          id,
          1,
          { body: `# Owner slice\n\n${body} with other words`, title: 'Owner slice 2' },
          true,
          session,
        );
        return d?.version ?? 0;
      }),
    );
    // The account's other workspaces already used all but one unit of its slice today.
    expect(
      await kbPlatformSystemRepository.reserveOwnerEmbeddings(
        stores.mongo.connection,
        owner,
        9,
        10,
      ),
    ).toBe(true);
    const before = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.embeddingUsage(tws),
    );
    const platformBefore = await kbPlatformSystemRepository.usage(stores.mongo.connection);
    const handler = (extra: Partial<Parameters<typeof createIngestHandler>[0]>) =>
      createIngestHandler({
        connection: stores.mongo.connection,
        repo: inst.api.kb.repo,
        embeddings: emb,
        events: { publish: () => Promise.resolve() },
        logger: silentLogger,
        maxChunksPerWorkspace: 100,
        ownerOf: (ws) => Promise.resolve(ws === tws ? owner : null),
        ownerDailyEmbeddings: 10,
        ...extra,
      });
    const run = (h: ReturnType<typeof createIngestHandler>) =>
      runInTenant({ workspaceId: tws }, () =>
        h({ ...jobContext({ documentId: id, version }), workspaceId: tws, finalAttempt: true }),
      ).catch((e: unknown) => e);
    const err = await run(handler({}));
    expect(err).toBeInstanceOf(PermanentJobError);
    expect((err as Error).message).toMatch(/owner reached \(10 chunks per account per day/);
    // Nothing was spent: the workspace's units came back and the platform was never charged.
    expect(
      await runInTenant({ workspaceId: tws }, () => inst.api.kb.repo.embeddingUsage(tws)),
    ).toBe(before);
    expect(await kbPlatformSystemRepository.usage(stores.mongo.connection)).toBe(platformBefore);
    expect(await kbPlatformSystemRepository.ownerUsage(stores.mongo.connection, owner)).toBe(9);

    // With room in the owner slice but a full platform, the owner's units come back too.
    const err2 = await run(
      handler({ ownerDailyEmbeddings: 1_000, platformDailyEmbeddings: platformBefore }),
    );
    expect((err2 as Error).message).toMatch(/platform reached its daily embedding allowance/);
    expect(await kbPlatformSystemRepository.ownerUsage(stores.mongo.connection, owner)).toBe(9);
    expect(
      await runInTenant({ workspaceId: tws }, () => inst.api.kb.repo.embeddingUsage(tws)),
    ).toBe(before);
  });

  it('a failed attempt gives back every unit it took, so retries charge once (review M6)', async () => {
    const t = await createUser(inst);
    const tws = toWorkspaceId(t.workspaceId);
    const owner = `refund-${t.workspaceId}`;
    const body = Array.from(
      { length: 3 },
      (_, i) => `## Part ${String(i)}\n\nRefund text ${String(i)} ${t.workspaceId}.`,
    ).join('\n\n');
    const id = await create(t, 'Refunds', `# Refunds\n\n${body}`);
    await waitState(t, id, ['ready', 'failed']);
    const version = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.transaction(async (session) => {
        const d = await inst.api.kb.repo.updateDocumentIfVersion(
          tws,
          id,
          1,
          { body: `# Refunds\n\n${body} with changed words`, title: 'Refunds 2' },
          true,
          session,
        );
        return d?.version ?? 0;
      }),
    );
    const usage = () =>
      runInTenant({ workspaceId: tws }, () => inst.api.kb.repo.embeddingUsage(tws));
    const before = await usage();
    const platformBefore = await kbPlatformSystemRepository.usage(stores.mongo.connection);
    const failing = new ControlledEmbeddings(new HashEmbeddings());
    failing.failWith = unavailable();
    const handler = (embeddings: EmbeddingProvider) =>
      createIngestHandler({
        connection: stores.mongo.connection,
        repo: inst.api.kb.repo,
        embeddings,
        events: { publish: () => Promise.resolve() },
        logger: silentLogger,
        maxChunksPerWorkspace: 100,
        ownerOf: (w) => Promise.resolve(w === tws ? owner : null),
      });
    // Three transient provider failures (Workers AI down): nothing stays charged.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const err = await runInTenant({ workspaceId: tws }, () =>
        handler(failing)({
          ...jobContext({ documentId: id, version }, { attempt }),
          workspaceId: tws,
        }),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
    }
    expect(failing.calls).toBe(3);
    expect(await usage()).toBe(before);
    expect(await kbPlatformSystemRepository.ownerUsage(stores.mongo.connection, owner)).toBe(0);
    expect(await kbPlatformSystemRepository.usage(stores.mongo.connection)).toBe(platformBefore);
    // The attempt that succeeds charges the embedded chunks once, on every counter.
    await runInTenant({ workspaceId: tws }, () =>
      handler(emb)({
        ...jobContext({ documentId: id, version }, { attempt: 4 }),
        workspaceId: tws,
      }),
    );
    const spent = (await usage()) - before;
    expect(spent).toBeGreaterThan(0);
    expect(await kbPlatformSystemRepository.ownerUsage(stores.mongo.connection, owner)).toBe(spent);
    expect(await kbPlatformSystemRepository.usage(stores.mongo.connection)).toBe(
      platformBefore + spent,
    );
  });

  it('a failed attempt gives units back to the day it took them from (re-review 2)', async () => {
    const t = await createUser(inst);
    const tws = toWorkspaceId(t.workspaceId);
    const owner = `midnight-${t.workspaceId}`;
    const id = await create(t, 'Midnight', `# Midnight\n\nMidnight refund text ${t.workspaceId}.`);
    await waitState(t, id, ['ready', 'failed']);
    const version = await runInTenant({ workspaceId: tws }, () =>
      inst.api.kb.repo.transaction(async (session) => {
        const d = await inst.api.kb.repo.updateDocumentIfVersion(
          tws,
          id,
          1,
          { body: `# Midnight\n\nOther midnight words ${t.workspaceId}.`, title: 'Midnight 2' },
          true,
          session,
        );
        return d?.version ?? 0;
      }),
    );
    // The attempt starts one second before midnight and fails after it.
    const takenAt = new Date(Date.UTC(2097, 2, 4, 23, 59, 59));
    const failing = new ControlledEmbeddings(new HashEmbeddings());
    failing.failWith = unavailable();
    const err = await runInTenant({ workspaceId: tws }, () =>
      createIngestHandler({
        connection: stores.mongo.connection,
        repo: inst.api.kb.repo,
        embeddings: failing,
        events: { publish: () => Promise.resolve() },
        logger: silentLogger,
        maxChunksPerWorkspace: 100,
        ownerOf: (w) => Promise.resolve(w === tws ? owner : null),
        now: () => takenAt,
      })({ ...jobContext({ documentId: id, version }), workspaceId: tws }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(failing.calls).toBe(1);
    expect(
      await runInTenant({ workspaceId: tws }, () => inst.api.kb.repo.embeddingUsage(tws, takenAt)),
    ).toBe(0);
    expect(
      await kbPlatformSystemRepository.ownerUsage(stores.mongo.connection, owner, takenAt),
    ).toBe(0);
    expect(await kbPlatformSystemRepository.usage(stores.mongo.connection, takenAt)).toBe(0);
  });

  it('a reservation dated before midnight never resets the next day (re-review 3)', async () => {
    const t = await createUser(inst);
    const tws = toWorkspaceId(t.workspaceId);
    const repo = inst.api.kb.repo;
    const inTenant = <T>(fn: () => Promise<T>) => runInTenant({ workspaceId: tws }, fn);
    const yesterday = new Date(Date.UTC(2097, 5, 9, 23, 59, 59));
    const today = new Date(Date.UTC(2097, 5, 10, 0, 0, 5));
    expect(await inTenant(() => repo.reserveEmbeddings(tws, 300, 500, today))).toBe(true);
    // A job that took its time stamp before midnight reserves after the roll-over: refused, and
    // today's count stays (the old roll-over moved the day back and reset it to 100).
    expect(await inTenant(() => repo.reserveEmbeddings(tws, 100, 500, yesterday))).toBe(false);
    expect(await inTenant(() => repo.embeddingUsage(tws, today))).toBe(300);
    // So the quota holds: 300 + 500 would be 800 of 500.
    expect(await inTenant(() => repo.reserveEmbeddings(tws, 500, 500, today))).toBe(false);
    expect(await inTenant(() => repo.reserveEmbeddings(tws, 200, 500, today))).toBe(true);
    expect(await inTenant(() => repo.embeddingUsage(tws, today))).toBe(500);
  });

  it('two first reservations of the day never refuse each other (review L1)', async () => {
    let refused = 0;
    for (let i = 0; i < 40; i++) {
      const day = new Date(Date.UTC(2098, 0, 1 + i));
      const r = await Promise.all([
        kbPlatformSystemRepository.reserveOwnerEmbeddings(
          stores.mongo.connection,
          `race-${String(i)}`,
          10,
          4_000,
          day,
        ),
        kbPlatformSystemRepository.reserveOwnerEmbeddings(
          stores.mongo.connection,
          `race-${String(i)}`,
          10,
          4_000,
          day,
        ),
        kbPlatformSystemRepository.reserveEmbeddings(stores.mongo.connection, 10, 12_000, day),
        kbPlatformSystemRepository.reserveEmbeddings(stores.mongo.connection, 10, 12_000, day),
      ]);
      refused += r.filter((x) => !x).length;
    }
    expect(refused).toBe(0);
  });

  it('the owner slice counter is atomic under concurrent reservations', async () => {
    const day = new Date(Date.UTC(2099, 0, 2));
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        kbPlatformSystemRepository.reserveOwnerEmbeddings(
          stores.mongo.connection,
          'acct',
          3,
          30,
          day,
        ),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await kbPlatformSystemRepository.ownerUsage(stores.mongo.connection, 'acct', day)).toBe(
      30,
    );
    // Another account has its own slice.
    expect(
      await kbPlatformSystemRepository.reserveOwnerEmbeddings(
        stores.mongo.connection,
        'other',
        3,
        30,
        day,
      ),
    ).toBe(true);
  });

  it('the platform counter is atomic under concurrent reservations', async () => {
    const day = new Date(Date.UTC(2099, 0, 1));
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        kbPlatformSystemRepository.reserveEmbeddings(stores.mongo.connection, 3, 30, day),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await kbPlatformSystemRepository.usage(stores.mongo.connection, day)).toBe(30);
  });
});

describe('model mismatch and re-embedding (review H2)', () => {
  it('old-model vectors leave the matrix at once, and the backfilled document is searchable again (warm and cold cache)', async () => {
    await inst.api.kb.runner.idle();
    // A fresh workspace: the owner's is at the small chunk budget used by this file.
    const m2 = await createUser(inst);
    const ws2 = toWorkspaceId(m2.workspaceId);
    const target = await create(
      m2,
      'Migration target',
      '# Migration\n\nZebra crossing quantum marmalade.',
    );
    await waitState(m2, target, ['ready']);
    const warm = await runInTenant({ workspaceId: ws2 }, () => inst.api.kb.search.matrix(ws2));
    expect(warm.rowDoc).toContain(target);
    // Simulate vectors (and the index record) left over from an older model.
    await runInTenant({ workspaceId: ws2 }, async () => {
      await inst.api.kb.repo.m.chunks.updateMany(
        { workspaceId: ws2, documentId: target },
        { $set: { embeddingModel: 'old/model:v0' } },
      );
      await inst.api.kb.repo.setDocumentFields(ws2, target, {
        'index.embeddingModel': 'old/model:v0',
      });
      await inst.api.kb.repo.bumpGeneration(ws2);
    });
    const stale = await request(inst.app)
      .get(`${kb(m2.workspaceId)}/status`)
      .set(bearer(m2.accessToken));
    expect(stale.body.chunks.stale).toBeGreaterThan(0);
    // The warm matrix no longer serves the old model's rows (never mix models).
    expect(
      (await runInTenant({ workspaceId: ws2 }, () => inst.api.kb.search.matrix(ws2))).rowDoc,
    ).not.toContain(target);

    const before = emb.texts;
    const re = await request(inst.app)
      .post(`${kb(m2.workspaceId)}/reindex`)
      .set(bearer(m2.accessToken))
      .send({ scope: 'stale' });
    expect(re.body.queued).toBeGreaterThanOrEqual(1);
    await eventually(
      async () => (await docOf(m2, target)).index.embeddingModel === emb.model,
      20_000,
    );
    await inst.api.kb.runner.idle();
    expect(emb.texts).toBeGreaterThan(before); // vectors of the old model are never reused
    const after = await request(inst.app)
      .get(`${kb(m2.workspaceId)}/status`)
      .set(bearer(m2.accessToken));
    expect(after.body.chunks.stale).toBe(0);

    // Searchable again, with a warm cache (same version, new indexSeq) ...
    const search = () =>
      request(inst.app)
        .get(`${kb(m2.workspaceId)}/search`)
        .query({ q: 'zebra quantum marmalade', mode: 'vector', minScore: 0 })
        .set(bearer(m2.accessToken));
    expect(
      (await search()).body.results.map((r: { documentId: string }) => r.documentId),
    ).toContain(target);
    // ... and after a restart (cold cache).
    inst.api.kb.index.evict(m2.workspaceId);
    expect(
      (await search()).body.results.map((r: { documentId: string }) => r.documentId),
    ).toContain(target);
  });
});

describe('chunk budget (ADR-0011 ingestion block)', () => {
  it('blocks ingestion above the workspace limit with a clear error, then refuses new documents', async () => {
    const t = await createUser(inst);
    const big = Array.from(
      { length: MAX_CHUNKS + 2 },
      (_, i) => `## Section ${String(i)}\n\nParagraph number ${String(i)} of the large document.`,
    ).join('\n\n');
    const small = await create(t, 'Small', '# Small\n\nFits in the budget.');
    await waitState(t, small, ['ready']);
    const id = await create(t, 'Too big', `# Big\n\n${big}`);
    const failed = await waitState(t, id, ['failed']);
    expect(failed.index.error).toMatch(/Knowledge base limit reached: 6 chunks per workspace/);
    expect(failed.index.attempts).toBe(1); // permanent: not retried
    // Fill the budget exactly, then creation is refused up front.
    const fill = Array.from(
      { length: MAX_CHUNKS - 1 },
      (_, i) => `## Part ${String(i)}\n\nFiller ${String(i)}.`,
    ).join('\n\n');
    const filler = await create(t, 'Filler', `# Filler\n\n${fill}`);
    await waitState(t, filler, ['ready']);
    const res = await request(inst.app)
      .post(`${kb(t.workspaceId)}/documents`)
      .set(bearer(t.accessToken))
      .send({ title: 'One more', body: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.error.reason).toBe('KB_LIMIT_REACHED');
  });
});

describe('retrieveForTicket (Phase 5 entry point)', () => {
  let t: TestUser;
  let tws: WorkspaceId;
  let publicId = '';

  beforeAll(async () => {
    t = await createUser(inst); // fresh workspace: the owner's is at the small chunk budget
    tws = toWorkspaceId(t.workspaceId);
    const res = await request(inst.app)
      .post(`${kb(t.workspaceId)}/documents`)
      .set(bearer(t.accessToken))
      .send({
        title: 'Reset FAQ',
        body: '# Reset FAQ\n\nCustomers reset a password from the sign-in page.',
        status: 'published',
        visibility: 'public',
      });
    publicId = res.body.document.id as string;
    await waitState(t, publicId, ['ready']);
  });

  it('embeds only PII-minimised ticket text and returns published passages', async () => {
    const id = await create(
      t,
      'Password reset',
      '# Password reset\n\nUse the Forgot password link on the sign-in page to reset your password.',
    );
    await waitState(t, id, ['ready']);
    emb.received = [];
    const out = await inst.api.kb.search.retrieveForTicket(
      tws,
      {
        subject: 'Cannot reset password',
        text: 'Hi, I am jane.doe@example.com, phone +44 20 7946 0958, card 4111 1111 1111 1111. How do I reset my password?\n\nOn Mon, Bob wrote:\n> old quoted text with bob@example.com',
      },
      { minScore: 0 },
    );
    expect(out.citations.map((c) => c.documentId)).toContain(id);
    const sent = emb.received.join('\n');
    expect(sent).toContain('[EMAIL_1]');
    expect(sent).toContain('[PHONE_1]');
    expect(sent).toContain('[CARD_1]');
    expect(sent).not.toMatch(/jane\.doe|7946|4111|bob@example|quoted/);
    expect(out.query).not.toContain('jane.doe');
  });

  it('customer audience only sees public documents', async () => {
    const out = await inst.api.kb.search.retrieveForTicket(
      tws,
      { text: 'reset my password' },
      { audience: 'customer', minScore: 0 },
    );
    expect(out.citations.map((c) => c.documentId)).toEqual([publicId]);
  });
});

describe('job fairness (noisy neighbour, ADR-0009)', () => {
  it("one tenant's thousands of bulk jobs do not delay another tenant's work", async () => {
    // Only this test's runner may claim (the instance runner has no handler for test jobs).
    await inst.api.kb.runner.stop();
    const fairQueue = new JobQueue(stores.mongo.connection, { workspaceCap: 2 });
    const runner = new JobRunner(fairQueue, silentLogger, {
      concurrency: 3,
      interactiveReserve: 1,
      pollMs: 20,
    });
    // Fairness is asserted on the ORDER of job starts, not on wall-clock delays, so the test is
    // deterministic on a loaded machine (Phase 8 flaky-test hygiene).
    const order: string[] = [];
    let bulkDoneA = 0;
    runner.register('test.bulk', async (job) => {
      order.push(String(job.payload['tag']));
      await new Promise((r) => setTimeout(r, 5));
      if (job.workspaceId === noisy) bulkDoneA++;
    });
    runner.register('test.interactive', (job) => {
      order.push(String(job.payload['tag']));
      return Promise.resolve();
    });
    const noisy = '01JDZ0000000000000000NZSYA';
    const quiet = '01JDZ0000000000000000QVTET';
    const now = new Date();
    const base = {
      status: 'queued',
      runAt: now,
      attempts: 0,
      maxAttempts: 3,
      lockedBy: null,
      leaseToken: null,
      lockedUntil: null,
      lastError: null,
      idempotencyKey: null,
      requestId: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    await runAsSystem('test', () =>
      fairQueue.model.insertMany(
        Array.from({ length: 2_000 }, (_, i) => ({
          ...base,
          type: 'test.bulk',
          priorityClass: 'bulk',
          workspaceId: noisy,
          payload: { tag: `a${String(i)}` },
        })),
      ),
    );
    runner.start();
    await eventually(() => Promise.resolve(bulkDoneA >= 20), 60_000);
    const startsBeforeB = order.length;
    await runAsSystem('test', () =>
      fairQueue.model.insertMany([
        {
          ...base,
          runAt: new Date(),
          type: 'test.interactive',
          priorityClass: 'interactive',
          workspaceId: quiet,
          payload: { tag: 'b-interactive' },
        },
        {
          ...base,
          runAt: new Date(),
          type: 'test.bulk',
          priorityClass: 'bulk',
          workspaceId: quiet,
          payload: { tag: 'b-bulk' },
        },
      ]),
    );
    await eventually(
      () => Promise.resolve(order.includes('b-interactive') && order.includes('b-bulk')),
      60_000,
    );
    await runner.stop();
    // How many of A's jobs started after B's jobs were queued and before each of them started.
    const aStartsBefore = (tag: string) =>
      order.slice(startsBeforeB, order.indexOf(tag)).filter((t) => t.startsWith('a')).length;
    // Interactive work takes the reserved slot at the next claim; B's bulk job is next in the
    // round robin. Allow for jobs already claimed in flight (concurrency 3, workspace cap 2).
    expect(aStartsBefore('b-interactive')).toBeLessThanOrEqual(6);
    expect(aStartsBefore('b-bulk')).toBeLessThanOrEqual(12);
    expect(bulkDoneA).toBeLessThan(1_000);
    await runAsSystem('test', () => fairQueue.model.deleteMany({ type: /^test\./ }));
  }, 180_000);
});
