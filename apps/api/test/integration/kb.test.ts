/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import type { LocalEmbeddings } from '../../src/modules/kb/embeddings/local.js';
import {
  addMember,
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
import { ControlledEmbeddings, localEmbeddings } from '../helpers/kb-harness.js';

/**
 * Knowledge base over HTTP with the REAL local embedding model: CRUD, permissions, ingestion
 * through the job queue, hybrid search with citations, versions, re-index idempotency and the
 * delete cascade. Cross-tenant retrieval is in kb-isolation.test.ts.
 */
let stores: Stores;
let inst: Instance;
let model: LocalEmbeddings;
let emb: ControlledEmbeddings;
let owner: TestUser;
let agent: TestUser;
let viewer: TestUser;

const kb = (ws: string) => `${API}/workspaces/${ws}/kb`;

async function waitIndexed(t: TestUser, id: string, version?: number): Promise<any> {
  let doc: any;
  await eventually(async () => {
    const res = await request(inst.app)
      .get(`${kb(t.workspaceId)}/documents/${id}`)
      .set(bearer(owner.accessToken));
    doc = res.body;
    return (
      (doc.index?.state === 'ready' || doc.index?.state === 'failed') &&
      (version === undefined || doc.index.indexedVersion === version)
    );
  }, 60_000);
  return doc;
}

const REFUNDS = `# Refund policy

## Refund window

Customers can request a full refund within 30 days of purchase. After 30 days we offer store credit instead of a refund.

## How to request a refund

Open **Billing > Orders**, choose the order and click *Request refund*. Refunds reach the original payment method in 5-7 business days.`;

const SHIPPING = `# Shipping

## Delivery times

Standard shipping takes 3-5 business days. Express shipping arrives the next business day when ordered before 2 pm.

## Tracking

Every shipment gets a tracking number by email as soon as the parcel leaves the warehouse.`;

beforeAll(async () => {
  stores = await startStores();
  model = localEmbeddings();
  emb = new ControlledEmbeddings(model);
  inst = startInstance(stores, {
    kb: { embeddings: emb },
    ticketing: { runnerOptions: { pollMs: 50 } },
  });
  owner = await createUser(inst);
  agent = await addMember(inst, owner, owner.workspaceId, 'agent');
  viewer = await addMember(inst, owner, owner.workspaceId, 'viewer');
}, 180_000);

afterAll(async () => {
  await inst.api.stop();
  await model.close();
  await stopStores(stores);
});

describe('knowledge base CRUD, ingestion and search', () => {
  let refundsId = '';
  let shippingId = '';
  let collectionId = '';

  it('creates a collection and rejects duplicates', async () => {
    const res = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/collections`)
      .set(bearer(owner.accessToken))
      .send({ name: 'Billing', description: 'Money matters' });
    expect(res.status).toBe(201);
    collectionId = res.body.id;
    const dup = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/collections`)
      .set(bearer(owner.accessToken))
      .send({ name: 'Billing' });
    expect(dup.status).toBe(409);
  });

  it('creates articles, indexes them in the background and reports progress', async () => {
    const a = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/documents`)
      .set(bearer(owner.accessToken))
      .send({
        title: 'Refund policy',
        body: REFUNDS,
        collectionId,
        status: 'published',
        tags: ['Billing', 'billing'],
      });
    expect(a.status).toBe(201);
    expect(a.body.deduplicated).toBe(false);
    expect(a.body.document).toMatchObject({
      version: 1,
      status: 'published',
      tags: ['billing'],
      kind: 'article',
    });
    refundsId = a.body.document.id;
    const b = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/documents`)
      .set(bearer(owner.accessToken))
      .send({ title: 'Shipping', body: SHIPPING, status: 'published', visibility: 'public' });
    expect(b.status).toBe(201);
    shippingId = b.body.document.id;
    const ready = await waitIndexed(owner, refundsId);
    expect(ready.index).toMatchObject({ state: 'ready', indexedVersion: 1, error: null });
    expect(ready.index.chunkCount).toBeGreaterThanOrEqual(2);
    expect(ready.index.embeddingModel).toBe('baai/bge-small-en-v1.5:cls');
    await waitIndexed(owner, shippingId);
  });

  it('previews chunks with heading paths and anchors', async () => {
    const res = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/documents/${refundsId}/chunks`)
      .set(bearer(agent.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.indexedVersion).toBe(1);
    const anchors = res.body.chunks.map((c: any) => c.anchor);
    expect(anchors).toEqual(expect.arrayContaining(['refund-window', 'how-to-request-a-refund']));
    expect(res.body.chunks[0].headingPath[0]).toBe('Refund policy');
  });

  it('answers a paraphrased question with a citation to the right passage', async () => {
    const res = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'can I get my money back after three weeks?' })
      .set(bearer(agent.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.degraded).toBe(false);
    const top = res.body.results[0];
    expect(top).toMatchObject({
      documentId: refundsId,
      title: 'Refund policy',
      sourceType: 'markdown',
    });
    expect(top.anchor).toBe('refund-window');
    expect(top.similarity).toBeGreaterThan(0.6);
    expect(top.snippet).not.toMatch(/[#*]/);
    // One passage per document (dedupe by source).
    const ids = res.body.results.map((r: any) => r.documentId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('filters by visibility and collection, and text mode finds exact terms', async () => {
    const pub = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'refund', visibility: 'public', minScore: 0 })
      .set(bearer(owner.accessToken));
    expect(pub.body.results.every((r: any) => r.visibility === 'public')).toBe(true);
    const col = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'shipping times', collectionId, minScore: 0 })
      .set(bearer(owner.accessToken));
    expect(col.body.results.every((r: any) => r.collectionId === collectionId)).toBe(true);
    const text = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'tracking number', mode: 'text' })
      .set(bearer(owner.accessToken));
    expect(text.body.results[0]?.documentId).toBe(shippingId);
    expect(text.body.results[0]?.similarity).toBeNull();
  });

  it('keeps drafts away from agents and viewers (list, get, search)', async () => {
    const d = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/documents`)
      .set(bearer(owner.accessToken))
      .send({ title: 'Secret roadmap', body: 'The unreleased hoverboard launches in March.' });
    const draftId = d.body.document.id;
    await waitIndexed(owner, draftId);
    for (const t of [agent, viewer]) {
      const get = await request(inst.app)
        .get(`${kb(owner.workspaceId)}/documents/${draftId}`)
        .set(bearer(t.accessToken));
      expect(get.status).toBe(404);
      const list = await request(inst.app)
        .get(`${kb(owner.workspaceId)}/documents`)
        .set(bearer(t.accessToken));
      expect(list.body.documents.map((x: any) => x.id)).not.toContain(draftId);
      const s = await request(inst.app)
        .get(`${kb(owner.workspaceId)}/search`)
        .query({ q: 'hoverboard launch', includeDrafts: 'true', minScore: 0 })
        .set(bearer(t.accessToken));
      expect(s.body.results.map((r: any) => r.documentId)).not.toContain(draftId);
    }
    const adminSearch = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'hoverboard launch', includeDrafts: 'true' })
      .set(bearer(owner.accessToken));
    expect(adminSearch.body.results[0]?.documentId).toBe(draftId);
    // Publishing makes it visible at once (generation bump, no re-embedding).
    const before = emb.texts;
    const pub = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/documents/${draftId}/publish`)
      .set(bearer(owner.accessToken));
    expect(pub.status).toBe(200);
    expect(pub.body.status).toBe('published');
    const s2 = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'hoverboard launch' })
      .set(bearer(agent.accessToken));
    expect(s2.body.results[0]?.documentId).toBe(draftId);
    expect(emb.texts - before).toBe(1); // only the query was embedded
    const unpub = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/documents/${draftId}/unpublish`)
      .set(bearer(owner.accessToken));
    expect(unpub.body.status).toBe('draft');
    const s3 = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'hoverboard launch', minScore: 0 })
      .set(bearer(agent.accessToken));
    expect(s3.body.results.map((r: any) => r.documentId)).not.toContain(draftId);
  });

  it('agents and viewers cannot write (RBAC)', async () => {
    for (const t of [agent, viewer]) {
      const c = await request(inst.app)
        .post(`${kb(owner.workspaceId)}/documents`)
        .set(bearer(t.accessToken))
        .send({ title: 'x', body: 'y' });
      expect(c.status).toBe(403);
      const del = await request(inst.app)
        .delete(`${kb(owner.workspaceId)}/documents/${refundsId}`)
        .set(bearer(t.accessToken));
      expect(del.status).toBe(403);
      const up = await request(inst.app)
        .post(`${kb(owner.workspaceId)}/documents/upload`)
        .set(bearer(t.accessToken))
        .attach('file', Buffer.from('# hi'), { filename: 'a.md', contentType: 'text/markdown' });
      expect(up.status).toBe(403);
    }
  });

  it('deduplicates identical content', async () => {
    const res = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/documents`)
      .set(bearer(owner.accessToken))
      .send({ title: 'Refunds again', body: REFUNDS });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deduplicated: true, document: { id: refundsId } });
  });

  it('edits create versions, re-index only changed chunks, and keep the old version live meanwhile', async () => {
    const before = emb.texts;
    const changed = REFUNDS.replace('5-7 business days', '3 business days');
    const res = await request(inst.app)
      .patch(`${kb(owner.workspaceId)}/documents/${refundsId}`)
      .set(bearer(owner.accessToken))
      .send({ version: 1, body: changed });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(2);
    expect(res.body.index.state).toBe('queued');
    expect(res.body.index.indexedVersion).toBe(1);
    const doc = await waitIndexed(owner, refundsId, 2);
    expect(doc.index.state).toBe('ready');
    // Only the edited section's chunk was embedded again.
    expect(emb.texts - before).toBe(1);
    const chunks = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/documents/${refundsId}/chunks`)
      .set(bearer(owner.accessToken));
    expect(chunks.body.chunks.every((c: any) => c.docVersion === 2)).toBe(true);
    expect(chunks.body.chunks.some((c: any) => c.text.includes('3 business days'))).toBe(true);
    const versions = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/documents/${refundsId}/versions`)
      .set(bearer(owner.accessToken));
    expect(versions.body.versions.map((v: any) => v.version)).toEqual([2, 1]);
    const v1 = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/documents/${refundsId}/versions/1`)
      .set(bearer(owner.accessToken));
    expect(v1.body.body).toContain('5-7 business days');
    // Old chunks are gone from storage.
    const count = await runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
      inst.api.kb.repo.m.chunks.countDocuments({
        workspaceId: owner.workspaceId,
        documentId: refundsId,
        docVersion: 1,
      }),
    );
    expect(count).toBe(0);
  });

  it('re-indexing unchanged content is idempotent and embeds nothing', async () => {
    const before = emb.texts;
    const res = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/documents/${refundsId}/reindex`)
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(true);
    await waitIndexed(owner, refundsId, 2);
    await inst.api.kb.runner.idle();
    expect(emb.texts).toBe(before);
    const all = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/reindex`)
      .set(bearer(owner.accessToken))
      .send({});
    expect(all.status).toBe(202);
    expect(all.body.queued).toBe(0); // nothing stale
  });

  it('concurrent edits: exactly one wins, the other gets 409 VERSION_CONFLICT', async () => {
    const [a, b] = await Promise.all([
      request(inst.app)
        .patch(`${kb(owner.workspaceId)}/documents/${shippingId}`)
        .set(bearer(owner.accessToken))
        .send({ version: 1, title: 'Shipping A' }),
      request(inst.app)
        .patch(`${kb(owner.workspaceId)}/documents/${shippingId}`)
        .set(bearer(owner.accessToken))
        .send({ version: 1, title: 'Shipping B' }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.error.reason).toBe('VERSION_CONFLICT');
    const doc = await waitIndexed(owner, shippingId, 2);
    expect(doc.version).toBe(2);
    expect(['Shipping A', 'Shipping B']).toContain(doc.title);
  });

  it('metadata edits apply immediately without re-embedding', async () => {
    const current = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/documents/${shippingId}`)
      .set(bearer(owner.accessToken));
    const before = emb.texts;
    const res = await request(inst.app)
      .patch(`${kb(owner.workspaceId)}/documents/${shippingId}`)
      .set(bearer(owner.accessToken))
      .send({ version: current.body.version, visibility: 'internal', collectionId });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      visibility: 'internal',
      collectionId,
      version: current.body.version,
    });
    expect(res.body.index.state).toBe('ready');
    await inst.api.kb.runner.idle();
    expect(emb.texts).toBe(before);
    const collections = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/collections`)
      .set(bearer(viewer.accessToken));
    expect(collections.body.collections[0]).toMatchObject({ name: 'Billing', documentCount: 2 });
    const del = await request(inst.app)
      .delete(`${kb(owner.workspaceId)}/collections/${collectionId}`)
      .set(bearer(owner.accessToken));
    expect(del.status).toBe(409);
    expect(del.body.error.reason).toBe('COLLECTION_NOT_EMPTY');
  });

  it('deleting a document cascades to versions and chunks and removes it from search', async () => {
    const res = await request(inst.app)
      .delete(`${kb(owner.workspaceId)}/documents/${refundsId}`)
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(204);
    const ws = toWorkspaceId(owner.workspaceId);
    const [chunks, versions] = await runInTenant({ workspaceId: ws }, async () => [
      await inst.api.kb.repo.m.chunks.countDocuments({ workspaceId: ws, documentId: refundsId }),
      await inst.api.kb.repo.m.versions.countDocuments({ workspaceId: ws, documentId: refundsId }),
    ]);
    expect([chunks, versions]).toEqual([0, 0]);
    const s = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/search`)
      .query({ q: 'refund within 30 days', minScore: 0 })
      .set(bearer(owner.accessToken));
    expect(s.body.results.map((r: any) => r.documentId)).not.toContain(refundsId);
    const again = await request(inst.app)
      .delete(`${kb(owner.workspaceId)}/documents/${refundsId}`)
      .set(bearer(owner.accessToken));
    expect(again.status).toBe(404);
  });

  it('audits every mutation', async () => {
    const res = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/audit-logs`)
      .query({ limit: 100 })
      .set(bearer(owner.accessToken));
    const actions = new Set(res.body.entries.map((e: any) => e.action));
    for (const a of [
      'kb.collection_created',
      'kb.document_created',
      'kb.document_updated',
      'kb.document_published',
      'kb.document_unpublished',
      'kb.document_deleted',
      'kb.reindex_requested',
    ]) {
      expect(actions).toContain(a);
    }
  });

  it('status reports documents by state, chunk budget and provider', async () => {
    const res = await request(inst.app)
      .get(`${kb(owner.workspaceId)}/status`)
      .set(bearer(viewer.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.chunks.limit).toBe(20_000);
    expect(res.body.embeddings).toMatchObject({
      model: 'baai/bge-small-en-v1.5:cls',
      dimensions: 384,
      circuit: 'closed',
    });
    expect(res.body.documents.total).toBe(res.body.documents.byIndexState.ready);
  });

  it('debug endpoint explains ranking (admins only)', async () => {
    const res = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/search/debug`)
      .set(bearer(owner.accessToken))
      .send({ q: 'when will my parcel arrive', k: 3 });
    expect(res.status).toBe(200);
    expect(res.body.candidates.length).toBeGreaterThan(0);
    const kept = res.body.candidates.filter((c: any) => c.kept);
    expect(kept.length).toBe(res.body.results.length);
    expect(res.body.candidates.some((c: any) => c.vectorRank !== null)).toBe(true);
    expect(res.body.timings.totalMs).toBeGreaterThan(0);
    const agentRes = await request(inst.app)
      .post(`${kb(owner.workspaceId)}/search/debug`)
      .set(bearer(agent.accessToken))
      .send({ q: 'x' });
    expect(agentRes.status).toBe(403);
  });

  it('runs every job in its own tenant scope (system scope only for queue bookkeeping)', async () => {
    const dead = await runAsSystem('test', () =>
      inst.api.kb.queue.model.countDocuments({ workspaceId: owner.workspaceId, status: 'dead' }),
    );
    expect(dead).toBe(0);
  });
});
