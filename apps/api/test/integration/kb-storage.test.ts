/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermanentJobError } from '../../src/infra/jobs/queue.js';
import type { JobContext } from '../../src/infra/jobs/runner.js';
import {
  registerStorageQuota,
  StorageQuota,
  StorageQuotaError,
} from '../../src/infra/storage/storage-quota.js';
import { runInTenant, toWorkspaceId, type WorkspaceId } from '../../src/infra/tenancy/context.js';
import { vectorToBuffer } from '../../src/modules/kb/embeddings/provider.js';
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
import { HashEmbeddings } from '../helpers/kb-harness.js';
import { silentLogger } from '../helpers/test-app.js';

/**
 * KB storage governance (release sweep RS-H2): article, version and chunk bytes count against the
 * workspace storage allowance (infra/storage/storage-quota.ts). Inserts are charged by the global
 * plugin; the KB charges what the plugin cannot see (chunk upserts, in-place article growth),
 * gives bytes back on deletes, and refuses with a clear 413 or a readable index error.
 */
let stores: Stores;
let inst: Instance;
let quota: StorageQuota;
const LIMIT = 2 * 1024 * 1024;
const emb = new HashEmbeddings();

const kb = (t: TestUser) => `${API}/workspaces/${t.workspaceId}/kb`;
const usage = async (t: TestUser) => (await quota.usage(t.workspaceId)).usedBytes;
const words = (n: number, seed: string) =>
  Array.from({ length: n }, (_, i) => `${seed}${String(i % 97)}`).join(' ');

async function create(t: TestUser, title: string, body: string) {
  return request(inst.app)
    .post(`${kb(t)}/documents`)
    .set(bearer(t.accessToken))
    .send({ title, body, status: 'published' });
}

async function waitReady(t: TestUser, id: string): Promise<any> {
  let doc: any;
  await eventually(async () => {
    doc = (
      await request(inst.app)
        .get(`${kb(t)}/documents/${id}`)
        .set(bearer(t.accessToken))
    ).body;
    return ['ready', 'failed'].includes(doc.index?.state);
  }, 20_000);
  return doc;
}

/** Bytes the workspace's KB rows take in MongoDB right now. */
async function storedKbBytes(ws: WorkspaceId): Promise<{ chunks: number; total: number }> {
  const m = inst.api.kb.repo.m;
  const sum = async (model: typeof m.chunks | typeof m.documents | typeof m.versions) => {
    const [row] = await (model as typeof m.chunks).aggregate<{ b: number }>([
      { $match: { workspaceId: ws } },
      { $group: { _id: null, b: { $sum: { $bsonSize: '$$ROOT' } } } },
    ]);
    return row?.b ?? 0;
  };
  return runInTenant({ workspaceId: ws }, async () => {
    const chunks = await sum(m.chunks);
    return { chunks, total: chunks + (await sum(m.documents)) + (await sum(m.versions)) };
  });
}

function jobContext(ws: WorkspaceId, payload: Record<string, unknown>): JobContext {
  return {
    id: 'storage-test-job',
    type: KB_INGEST_JOB,
    workspaceId: ws,
    payload,
    attempt: 1,
    maxAttempts: 5,
    finalAttempt: true,
    signal: new AbortController().signal,
    assertLease: () => Promise.resolve(),
  };
}

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores, { kb: { embeddings: emb } });
  quota = new StorageQuota({
    connection: stores.mongo.connection,
    profile: () => Promise.resolve({ plan: 'free', verifiedOwner: true }),
    limits: { tiers: { demo: LIMIT, unverified: LIMIT, verified: LIMIT } },
  });
  registerStorageQuota(stores.mongo.connection, quota);
}, 120_000);

afterAll(async () => {
  registerStorageQuota(stores.mongo.connection, null);
  await inst.api.stop();
  await stopStores(stores);
});

describe('KB bytes count against the workspace storage allowance (RS-H2)', () => {
  it('charges the article and its indexed chunks, the growth of an edit, and gives it all back on delete', async () => {
    const t = await createUser(inst);
    const ws = toWorkspaceId(t.workspaceId);
    const res = await create(t, 'Storage charged', `# Storage\n\n${words(600, 'alpha')}`);
    expect(res.status).toBe(201);
    const id = res.body.document.id as string;
    expect((await waitReady(t, id)).index.state).toBe('ready');

    const stored = await storedKbBytes(ws);
    expect(stored.chunks).toBeGreaterThan(0);
    const indexed = await usage(t);
    // Article and version inserts (plugin) plus the chunk upserts (KB), within estimate error.
    expect(indexed).toBeGreaterThanOrEqual(stored.chunks);
    expect(indexed).toBeGreaterThan(stored.total * 0.8);
    expect(indexed).toBeLessThan(stored.total * 1.2);

    const before = await usage(t);
    const edit = await request(inst.app)
      .patch(`${kb(t)}/documents/${id}`)
      .set(bearer(t.accessToken))
      .send({ version: 1, body: `# Storage\n\n${words(600, 'alpha')}\n\n${words(1500, 'beta')}` });
    expect(edit.status).toBe(200);
    // The body and its rendered HTML grow in place, and a second version is stored.
    expect((await usage(t)) - before).toBeGreaterThan(3 * 1500 * 5);
    await waitReady(t, id);

    const full = await usage(t);
    const del = await request(inst.app)
      .delete(`${kb(t)}/documents/${id}`)
      .set(bearer(t.accessToken));
    expect(del.status).toBe(204);
    await eventually(async () => (await storedKbBytes(ws)).total === 0, 10_000);
    expect(await usage(t)).toBeLessThan(full / 10);
  });

  it('refuses an edit or a new article beyond the allowance with 413 QUOTA_EXCEEDED and changes nothing', async () => {
    const t = await createUser(inst);
    const res = await create(t, 'Small', '# Small\n\nShort article.');
    const id = res.body.document.id as string;
    await waitReady(t, id);
    await quota.setUsage(t.workspaceId, LIMIT - 2_000);

    const edit = await request(inst.app)
      .patch(`${kb(t)}/documents/${id}`)
      .set(bearer(t.accessToken))
      .send({ version: 1, body: `# Small\n\n${words(2000, 'gamma')}` });
    expect(edit.status).toBe(413);
    expect(edit.body.error.code).toBe('QUOTA_EXCEEDED');
    expect(edit.body.error.message).toMatch(/storage allowance/);
    const doc = (
      await request(inst.app)
        .get(`${kb(t)}/documents/${id}`)
        .set(bearer(t.accessToken))
    ).body;
    expect(doc.version).toBe(1);
    expect(await usage(t)).toBe(LIMIT - 2_000);

    const big = await create(t, 'Too big', `# Too big\n\n${words(2000, 'delta')}`);
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('QUOTA_EXCEEDED');
    expect(await usage(t)).toBe(LIMIT - 2_000);
  });

  it('fails indexing with a readable error before spending embeddings when the chunks would not fit', async () => {
    const t = await createUser(inst);
    const ws = toWorkspaceId(t.workspaceId);
    const res = await create(t, 'Index me', `# Index me\n\n${words(300, 'eps')}`);
    const id = res.body.document.id as string;
    await waitReady(t, id);
    const repo = inst.api.kb.repo;
    // A new content version without a queued job, then the allowance is nearly used.
    const version = await runInTenant({ workspaceId: ws }, () =>
      repo.transaction(async (session) => {
        const d = await repo.updateDocumentIfVersion(
          ws,
          id,
          1,
          { body: `# Index me\n\n${words(300, 'zeta')}`, 'index.state': 'queued' },
          true,
          session,
        );
        return d?.version ?? 0;
      }),
    );
    await quota.setUsage(t.workspaceId, LIMIT - 500);
    const spentBefore = await runInTenant({ workspaceId: ws }, () => repo.embeddingUsage(ws));
    const handler = createIngestHandler({
      connection: stores.mongo.connection,
      repo,
      embeddings: emb,
      events: { publish: () => Promise.resolve() },
      logger: silentLogger,
      maxChunksPerWorkspace: 100,
    });
    const err = await runInTenant({ workspaceId: ws }, () =>
      handler(jobContext(ws, { documentId: id, version })),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermanentJobError);
    expect((err as Error).message).toMatch(/used its storage allowance/);
    expect(await runInTenant({ workspaceId: ws }, () => repo.embeddingUsage(ws))).toBe(spentBefore);
    const doc = await runInTenant({ workspaceId: ws }, () => repo.findDocument(ws, id));
    expect(doc?.index.state).toBe('failed');
    expect(doc?.index.error).toMatch(/storage allowance/);
  });

  /** A document with a new content version and no queued job (the test runs the handler). */
  async function pendingVersion(
    t: TestUser,
    seed: string,
  ): Promise<{ id: string; version: number }> {
    const ws = toWorkspaceId(t.workspaceId);
    const res = await create(t, `Doc ${seed}`, `# Doc ${seed}\n\n${words(300, seed)}`);
    const id = res.body.document.id as string;
    await waitReady(t, id);
    const repo = inst.api.kb.repo;
    const version = await runInTenant({ workspaceId: ws }, () =>
      repo.transaction(async (session) => {
        const d = await repo.updateDocumentIfVersion(
          ws,
          id,
          1,
          { body: `# Doc ${seed}\n\n${words(300, `${seed}x`)}`, 'index.state': 'queued' },
          true,
          session,
        );
        return d?.version ?? 0;
      }),
    );
    return { id, version };
  }

  it("checks the owner's aggregate before spending embeddings, with the owner reason (review M6)", async () => {
    const t = await createUser(inst);
    const ws = toWorkspaceId(t.workspaceId);
    const { id, version } = await pendingVersion(t, 'own');
    const ownerId = `owner-${t.workspaceId}`;
    const ownerQuota = new StorageQuota({
      connection: stores.mongo.connection,
      profile: () => Promise.resolve({ plan: 'free', verifiedOwner: true, ownerUserId: ownerId }),
      limits: { tiers: { demo: LIMIT, unverified: LIMIT, verified: LIMIT }, owner: LIMIT },
    });
    await ownerQuota.setOwnerUsage(ownerId, LIMIT - 500);
    const repo = inst.api.kb.repo;
    const spentBefore = await runInTenant({ workspaceId: ws }, () => repo.embeddingUsage(ws));
    registerStorageQuota(stores.mongo.connection, ownerQuota);
    try {
      const handler = createIngestHandler({
        connection: stores.mongo.connection,
        repo,
        embeddings: emb,
        events: { publish: () => Promise.resolve() },
        logger: silentLogger,
        maxChunksPerWorkspace: 100,
      });
      const err = await runInTenant({ workspaceId: ws }, () =>
        handler(jobContext(ws, { documentId: id, version })),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PermanentJobError);
      expect((err as Error).message).toMatch(
        /owner of this workspace has used the storage allowance shared/,
      );
      expect(await runInTenant({ workspaceId: ws }, () => repo.embeddingUsage(ws))).toBe(
        spentBefore,
      );
    } finally {
      registerStorageQuota(stores.mongo.connection, quota);
    }
  });

  it('a storage refusal at the chunk write gives the embedding units back (review M6)', async () => {
    const t = await createUser(inst);
    const ws = toWorkspaceId(t.workspaceId);
    const { id, version } = await pendingVersion(t, 'ref');
    // The pre-check sees room (a stale reading), the atomic write does not.
    class StaleReading extends StorageQuota {
      override async usage(workspaceId: string) {
        return { ...(await super.usage(workspaceId)), usedBytes: 0 };
      }
    }
    const stale = new StaleReading({
      connection: stores.mongo.connection,
      profile: () => Promise.resolve({ plan: 'free', verifiedOwner: true }),
      limits: { tiers: { demo: LIMIT, unverified: LIMIT, verified: LIMIT } },
    });
    await stale.setUsage(t.workspaceId, LIMIT - 100);
    const repo = inst.api.kb.repo;
    const spentBefore = await runInTenant({ workspaceId: ws }, () => repo.embeddingUsage(ws));
    const platformBefore = await kbPlatformSystemRepository.usage(stores.mongo.connection);
    registerStorageQuota(stores.mongo.connection, stale);
    try {
      const handler = createIngestHandler({
        connection: stores.mongo.connection,
        repo,
        embeddings: emb,
        events: { publish: () => Promise.resolve() },
        logger: silentLogger,
        maxChunksPerWorkspace: 100,
      });
      const err = await runInTenant({ workspaceId: ws }, () =>
        handler(jobContext(ws, { documentId: id, version })),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PermanentJobError);
      expect((err as Error).message).toMatch(/This workspace has used its storage allowance/);
      expect(await runInTenant({ workspaceId: ws }, () => repo.embeddingUsage(ws))).toBe(
        spentBefore,
      );
      expect(await kbPlatformSystemRepository.usage(stores.mongo.connection)).toBe(platformBefore);
    } finally {
      registerStorageQuota(stores.mongo.connection, quota);
    }
  });

  it('a chunk write beyond the allowance is refused before anything is stored', async () => {
    const t = await createUser(inst);
    const ws = toWorkspaceId(t.workspaceId);
    const res = await create(t, 'Chunks', '# Chunks\n\nA little text.');
    const id = res.body.document.id as string;
    await waitReady(t, id);
    await quota.setUsage(t.workspaceId, LIMIT - 100);
    const repo = inst.api.kb.repo;
    const [vector] = await emb.embed(['x']);
    const row = {
      ord: 0,
      headingPath: [],
      anchor: null,
      context: 'Chunks',
      text: words(50, 'eta'),
      tokenCount: 50,
      hash: 'storage-test',
      suspicious: false,
      embedding: vectorToBuffer(vector ?? new Float32Array(emb.dimensions)),
      embeddingModel: emb.model,
      dims: emb.dimensions,
      createdAt: new Date(),
    };
    const err = await runInTenant({ workspaceId: ws }, () =>
      repo.replaceVersionChunks(ws, id, 99, [row]),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageQuotaError);
    expect(await runInTenant({ workspaceId: ws }, () => repo.countVersionChunks(ws, id, 99))).toBe(
      0,
    );
    expect(await usage(t)).toBe(LIMIT - 100);
  });
});
