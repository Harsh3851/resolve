/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { gzipSync } from 'node:zlib';
import { API_KEY_SCOPES } from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runInTenant, TenantScopeError, toWorkspaceId } from '../../src/infra/tenancy/context.js';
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
import { ControlledEmbeddings, HashEmbeddings, makePdf } from '../helpers/kb-harness.js';

/**
 * Tenant isolation of retrieval (critical: one workspace can never retrieve another's chunks,
 * whatever the query, filters, ids or credentials), plus upload validation. Uses deterministic
 * hash embeddings: isolation must hold independently of model semantics.
 */
let stores: Stores;
let inst: Instance;
let emb: ControlledEmbeddings;
let a: TestUser;
let b: TestUser;
let keyB = '';

const kb = (ws: string) => `${API}/workspaces/${ws}/kb`;
const SECRET = 'zanzibar quokka passphrase 7781 alpha';

async function indexed(t: TestUser, id: string): Promise<any> {
  let doc: any;
  await eventually(async () => {
    const r = await request(inst.app)
      .get(`${kb(t.workspaceId)}/documents/${id}`)
      .set(bearer(t.accessToken));
    doc = r.body;
    if (doc.index?.state === 'ready' || doc.index?.state === 'failed') return true;
    // Deterministic under load (review L1): wait for the runner to drain instead of relying on a
    // short wall-clock window.
    await inst.api.kb.runner.idle();
    return false;
  }, 180_000);
  return doc;
}

beforeAll(async () => {
  stores = await startStores();
  emb = new ControlledEmbeddings(new HashEmbeddings());
  inst = startInstance(stores, {
    kb: { embeddings: emb },
    ticketing: { runnerOptions: { pollMs: 50 } },
  });
  a = await createUser(inst);
  b = await createUser(inst);
  const key = await request(inst.app)
    .post(`${API}/workspaces/${b.workspaceId}/api-keys`)
    .set(bearer(b.accessToken))
    .send({ name: 'kb', scopes: [...API_KEY_SCOPES] });
  keyB = key.body.secret;
}, 120_000);

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('cross-tenant isolation of KB retrieval (XT)', () => {
  let aDoc = '';
  let aCollection = '';
  let aChunk = '';

  beforeAll(async () => {
    const col = await request(inst.app)
      .post(`${kb(a.workspaceId)}/collections`)
      .set(bearer(a.accessToken))
      .send({ name: 'Private' });
    aCollection = col.body.id;
    const res = await request(inst.app)
      .post(`${kb(a.workspaceId)}/documents`)
      .set(bearer(a.accessToken))
      .send({
        title: 'Vault',
        body: `# Vault\n\nThe ${SECRET} opens the vault.`,
        status: 'published',
        visibility: 'public',
        collectionId: aCollection,
      });
    aDoc = res.body.document.id;
    await indexed(a, aDoc);
    const chunks = await request(inst.app)
      .get(`${kb(a.workspaceId)}/documents/${aDoc}/chunks`)
      .set(bearer(a.accessToken));
    aChunk = chunks.body.chunks[0].id;
    // B has its own content, so B's index is not empty.
    const own = await request(inst.app)
      .post(`${kb(b.workspaceId)}/documents`)
      .set(bearer(b.accessToken))
      .send({ title: 'Hello', body: '# Hello\n\nWelcome to workspace B.', status: 'published' });
    await indexed(b, own.body.document.id);
  });

  it('A finds its own secret (control)', async () => {
    const r = await request(inst.app)
      .get(`${kb(a.workspaceId)}/search`)
      .query({ q: SECRET, minScore: 0 })
      .set(bearer(a.accessToken));
    expect(r.body.results[0]?.documentId).toBe(aDoc);
  });

  it.each(['hybrid', 'vector', 'text'])(
    'B never retrieves A chunks (%s mode, no floor, all filters)',
    async (mode) => {
      for (const query of [
        { q: SECRET, mode, minScore: 0, k: 20 },
        { q: SECRET, mode, minScore: 0, k: 20, collectionId: aCollection },
        { q: SECRET, mode, minScore: 0, k: 20, visibility: 'public', includeDrafts: 'true' },
      ]) {
        const r = await request(inst.app)
          .get(`${kb(b.workspaceId)}/search`)
          .query(query)
          .set(bearer(b.accessToken));
        expect(r.status).toBe(200);
        const ids = r.body.results.map((x: any) => x.documentId);
        expect(ids).not.toContain(aDoc);
        expect(JSON.stringify(r.body)).not.toContain('zanzibar');
      }
    },
  );

  it('B cannot read A documents, chunks or versions by id, and A paths are 404 for B', async () => {
    for (const path of [
      `documents/${aDoc}`,
      `documents/${aDoc}/chunks`,
      `documents/${aDoc}/versions`,
    ]) {
      const own = await request(inst.app)
        .get(`${kb(b.workspaceId)}/${path}`)
        .set(bearer(b.accessToken));
      expect(own.status).toBe(404);
      const foreign = await request(inst.app)
        .get(`${kb(a.workspaceId)}/${path}`)
        .set(bearer(b.accessToken));
      expect(foreign.status).toBe(404);
    }
    const s = await request(inst.app)
      .get(`${kb(a.workspaceId)}/search`)
      .query({ q: SECRET })
      .set(bearer(b.accessToken));
    expect(s.status).toBe(404);
  });

  it('B cannot mutate A documents or collections through its own workspace', async () => {
    const patch = await request(inst.app)
      .patch(`${kb(b.workspaceId)}/documents/${aDoc}`)
      .set(bearer(b.accessToken))
      .send({ version: 1, title: 'pwned' });
    expect(patch.status).toBe(404);
    const del = await request(inst.app)
      .delete(`${kb(b.workspaceId)}/documents/${aDoc}`)
      .set(bearer(b.accessToken));
    expect(del.status).toBe(404);
    const reidx = await request(inst.app)
      .post(`${kb(b.workspaceId)}/documents/${aDoc}/reindex`)
      .set(bearer(b.accessToken));
    expect(reidx.status).toBe(404);
    const col = await request(inst.app)
      .delete(`${kb(b.workspaceId)}/collections/${aCollection}`)
      .set(bearer(b.accessToken));
    expect(col.status).toBe(404);
    // Filing a B document into A's collection is rejected (collection not found in B).
    const create = await request(inst.app)
      .post(`${kb(b.workspaceId)}/documents`)
      .set(bearer(b.accessToken))
      .send({ title: 'x', body: 'cross', collectionId: aCollection });
    expect(create.status).toBe(400);
    const still = await request(inst.app)
      .get(`${kb(a.workspaceId)}/documents/${aDoc}`)
      .set(bearer(a.accessToken));
    expect(still.body.title).toBe('Vault');
  });

  it("B's API key with every KB scope sees nothing of A", async () => {
    const r = await request(inst.app)
      .get(`${kb(b.workspaceId)}/search`)
      .query({ q: SECRET, minScore: 0, k: 20 })
      .set(bearer(keyB));
    expect(r.status).toBe(200);
    expect(r.body.results.map((x: any) => x.documentId)).not.toContain(aDoc);
    const foreign = await request(inst.app)
      .get(`${kb(a.workspaceId)}/search`)
      .query({ q: SECRET })
      .set(bearer(keyB));
    expect(foreign.status).toBe(404);
  });

  it('a body-supplied workspaceId is ignored (the document lands in the caller workspace)', async () => {
    const res = await request(inst.app)
      .post(`${kb(b.workspaceId)}/documents`)
      .set(bearer(b.accessToken))
      .send({ title: 'Injected', body: 'body injection attempt', workspaceId: a.workspaceId });
    expect(res.status).toBe(201);
    const list = await request(inst.app)
      .get(`${kb(a.workspaceId)}/documents`)
      .set(bearer(a.accessToken));
    expect(list.body.documents.map((d: any) => d.title)).not.toContain('Injected');
  });

  it('service level: retrieveForTicket and search refuse to run in another tenant scope', async () => {
    const wsA = toWorkspaceId(a.workspaceId);
    const wsB = toWorkspaceId(b.workspaceId);
    await expect(
      runInTenant({ workspaceId: wsB }, () =>
        inst.api.kb.search.retrieveForTicket(wsA, { text: SECRET }),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
    await expect(
      runInTenant({ workspaceId: wsB }, () =>
        inst.api.kb.search.run(wsA, {
          query: SECRET,
          k: 5,
          mode: 'hybrid',
          filters: { includeDrafts: true },
        }),
      ),
    ).rejects.toBeInstanceOf(TenantScopeError);
    // In its own scope B gets only B results even when asking with A's chunk id in a filter-like query.
    const own = await inst.api.kb.search.retrieveForTicket(wsB, { subject: aChunk, text: SECRET });
    expect(own.citations.map((c) => c.documentId)).not.toContain(aDoc);
    // The matrix cache holds one entry per workspace and B's never contains A's chunk ids.
    const mB = await runInTenant({ workspaceId: wsB }, () => inst.api.kb.search.matrix(wsB));
    expect(mB.chunkIds).not.toContain(aChunk);
    expect(mB.workspaceId).toBe(b.workspaceId);
  });
});

describe('uploads: validation and sanitisation', () => {
  const upload = (t: TestUser) =>
    request(inst.app)
      .post(`${kb(t.workspaceId)}/documents/upload`)
      .set(bearer(t.accessToken));

  it('accepts markdown, text, HTML and PDF', async () => {
    const md = await upload(a)
      .field('status', 'published')
      .field('tags', 'faq, Billing')
      .attach('file', Buffer.from('# Returns\n\nReturn items within 14 days.'), {
        filename: 'returns.md',
        contentType: 'text/markdown',
      });
    expect(md.status).toBe(201);
    expect(md.body.document).toMatchObject({
      kind: 'file',
      sourceType: 'markdown',
      title: 'Returns',
      tags: ['faq', 'billing'],
      file: { name: 'returns.md' },
    });
    const txt = await upload(a).attach(
      'file',
      Buffer.from('Plain text notes about warranty claims.'),
      { filename: 'notes.txt', contentType: 'text/plain' },
    );
    expect(txt.status).toBe(201);
    expect(txt.body.document.title).toBe('notes');
    const html = await upload(a).attach(
      'file',
      Buffer.from(
        '<html><head><title>Warranty</title><script>alert(1)</script></head><body><h1>Warranty</h1><p onclick="steal()">Two years <b>parts</b> &amp; labour.</p><a href="javascript:alert(1)">click</a><style>p{}</style></body></html>',
      ),
      { filename: 'warranty.html', contentType: 'text/html' },
    );
    expect(html.status).toBe(201);
    expect(html.body.document.title).toBe('Warranty');
    expect(html.body.document.body).toContain('# Warranty');
    expect(html.body.document.body).toContain('Two years parts & labour.');
    expect(html.body.document.body).not.toMatch(/script|alert|onclick|steal|javascript|<|p\{\}/i);
    const pdf = await upload(a).attach(
      'file',
      makePdf([
        [
          { text: 'Battery care', size: 22 },
          { text: 'Charge the battery fully before first use.' },
        ],
      ]),
      { filename: 'battery.pdf', contentType: 'application/pdf' },
    );
    expect(pdf.status).toBe(201);
    expect(pdf.body.document.sourceType).toBe('pdf');
    expect(pdf.body.document.body).toContain('Charge the battery fully');
    const doc = await indexed(a, pdf.body.document.id);
    expect(doc.index.state).toBe('ready');
  });

  it('re-uploading the same content deduplicates', async () => {
    const res = await upload(a).attach(
      'file',
      Buffer.from('# Returns\n\nReturn items within 14 days.'),
      { filename: 'copy.md', contentType: 'text/markdown' },
    );
    expect(res.status).toBe(200);
    expect(res.body.deduplicated).toBe(true);
  });

  it('strips raw HTML and unsafe links from markdown, keeps code', async () => {
    const md = [
      '# Tips',
      '',
      'Hello <script>fetch("//evil")</script><img src=x onerror=alert(1)> world.',
      '[a](javascript:alert(1)) [b](JaVa&#x53;cript:alert(1)) [c](https://example.com) [d](data:text/html;base64,xx)',
      '<javascript:alert(1)>',
      '',
      '[ref]: vbscript:msgbox',
      '',
      '```html',
      '<script>kept in code</script>',
      '```',
      'Inline `<b>code</b>` stays.',
    ].join('\n');
    const res = await upload(a).attach('file', Buffer.from(md), {
      filename: 'tips.md',
      contentType: 'text/markdown',
    });
    expect(res.status).toBe(201);
    const body: string = res.body.document.body;
    const html: string = res.body.document.bodyHtml;
    // Raw HTML tags are dropped (text between inline tags is kept as inert text).
    expect(body).toContain('Hello fetch("//evil") world.');
    expect(body).not.toMatch(
      /<script>fetch|<img|onerror|\]\(\s*(javascript|vbscript|data):|<javascript:|\]:\s*vbscript/i,
    );
    expect(body).toContain('[a](#) [b](#) [c](https://example.com) [d](#)');
    expect(body).toContain('<script>kept in code</script>'); // fenced code is text
    expect(body).toContain('`<b>code</b>`');
    expect(html).not.toMatch(/<script|<img|(href|src)="\s*(javascript|vbscript|data):/i);
    expect(html).toContain('&lt;script&gt;kept in code&lt;/script&gt;');
  });

  it('rejects unsupported types (415) and content that does not match (400)', async () => {
    const exe = await upload(a).attach('file', Buffer.from('MZ\x90\x00'), {
      filename: 'tool.exe',
      contentType: 'application/octet-stream',
    });
    expect(exe.status).toBe(415);
    expect(exe.body.error).toMatchObject({
      code: 'UNSUPPORTED_MEDIA_TYPE',
      reason: 'UNSUPPORTED_FILE_TYPE',
    });
    const docx = await upload(a).attach('file', Buffer.from('PK\x03\x04rest'), {
      filename: 'spec.docx',
    });
    expect(docx.status).toBe(415);
    const fakePdf = await upload(a).attach('file', Buffer.from('# not a pdf'), {
      filename: 'x.pdf',
      contentType: 'application/pdf',
    });
    expect(fakePdf.status).toBe(400);
    expect(fakePdf.body.error.reason).toBe('FILE_CONTENT_MISMATCH');
    const zipAsMd = await upload(a).attach('file', Buffer.from('PK\x03\x04payload'), {
      filename: 'evil.md',
      contentType: 'text/markdown',
    });
    expect(zipAsMd.body.error.reason).toBe('FILE_CONTENT_MISMATCH');
    const wrongMime = await upload(a).attach('file', Buffer.from('# hi'), {
      filename: 'a.md',
      contentType: 'image/png',
    });
    expect(wrongMime.body.error.reason).toBe('FILE_CONTENT_MISMATCH');
    const badUtf8 = await upload(a).attach('file', Buffer.from([0x23, 0x20, 0xc3, 0x28, 0x41]), {
      filename: 'bad.txt',
      contentType: 'text/plain',
    });
    expect(badUtf8.body.error.reason).toBe('FILE_CONTENT_MISMATCH');
    const nul = await upload(a).attach('file', Buffer.from('abc\x00def'), { filename: 'nul.txt' });
    expect(nul.body.error.reason).toBe('FILE_CONTENT_MISMATCH');
    const empty = await upload(a).attach('file', Buffer.alloc(0), { filename: 'empty.md' });
    expect(empty.status).toBe(400);
    const corrupt = await upload(a).attach('file', Buffer.from('%PDF-1.7\n garbage'), {
      filename: 'broken.pdf',
      contentType: 'application/pdf',
    });
    expect(corrupt.status).toBe(400);
    expect(corrupt.body.error.reason).toBe('FILE_UNREADABLE');
  });

  it('rejects oversized files with 413 and compressed or non-multipart bodies with 415', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024 + 1, 0x61);
    const res = await upload(a).attach('file', big, {
      filename: 'big.txt',
      contentType: 'text/plain',
    });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    const gz = await upload(a)
      .set('Content-Type', 'multipart/form-data; boundary=x')
      .set('Content-Encoding', 'gzip')
      .send(gzipSync(Buffer.from('--x\r\n')));
    expect(gz.status).toBe(415);
    const json = await upload(a).send({ file: 'aGk=' });
    expect(json.status).toBe(415);
    const nofile = await upload(a).field('title', 'no file');
    expect(nofile.status).toBe(400);
    expect(nofile.body.error.details[0].path).toBe('body.file');
  });

  it('rejects a PDF decompression bomb without exhausting the process', async () => {
    const { deflateSync } = await import('node:zlib');
    const bomb = deflateSync(Buffer.alloc(80 * 1024 * 1024));
    const rss = process.memoryUsage().rss;
    const res = await upload(a).attach(
      'file',
      makePdf([[{ text: 'hello' }]], { extraStream: bomb }),
      { filename: 'bomb.pdf', contentType: 'application/pdf' },
    );
    expect(res.status).toBe(400);
    expect(res.body.error.reason).toBe('FILE_UNREADABLE');
    expect(res.body.error.message).toMatch(/unsafe size/);
    expect(process.memoryUsage().rss - rss).toBeLessThan(200 * 1024 * 1024);
  });

  it('validates text fields of the upload', async () => {
    const res = await upload(a)
      .field('visibility', 'everyone')
      .attach('file', Buffer.from('# x\n\ny'), { filename: 'x.md' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });
});
