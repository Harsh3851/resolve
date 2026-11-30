import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { principalOf, tenantContext } from '../../http/middleware/auth.js';
import { createRateLimiter } from '../../http/middleware/rate-limit.js';
import { minimisePii } from '../../infra/privacy/pii.js';
import type { UploadedFile } from './ingest/extract.js';
import type { KbSearchService } from './retrieval/search.js';
import type { KbService } from './service.js';
import { kbUpload } from './upload.js';

export function registerKbRoutes(
  bind: Bind,
  kb: KbService,
  search: KbSearchService,
  opts: { previewsPerMinute?: number } = {},
): void {
  // Editor previews run the sandboxed sanitiser: 30 per member per minute (in-process, ADR-0012),
  // on top of the sanitiser's own per-workspace queue cap.
  const previewLimit = createRateLimiter({
    name: 'kb-preview',
    windowMs: 60_000,
    limit: opts.previewsPerMinute ?? 30,
    key: (req) => {
      const p = req.res ? principalOf(req.res) : null;
      return p?.kind === 'user' ? p.userId : 'unknown';
    },
  });
  bind(CONTRACTS.previewKbMarkdown, [previewLimit], async ({ body }, _req, res) => {
    res.set('Cache-Control', 'no-store').json(await kb.preview(tenantContext(res), body.markdown));
  });

  bind(CONTRACTS.listKbCollections, [], async (_input, _req, res) => {
    res.json(await kb.listCollections(tenantContext(res)));
  });

  bind(CONTRACTS.createKbCollection, [], async ({ body }, _req, res) => {
    res.status(201).json(await kb.createCollection(tenantContext(res), body));
  });

  bind(CONTRACTS.updateKbCollection, [], async ({ params, body }, _req, res) => {
    res.json(await kb.updateCollection(tenantContext(res), params.collectionId, body));
  });

  bind(CONTRACTS.deleteKbCollection, [], async ({ params }, _req, res) => {
    await kb.deleteCollection(tenantContext(res), params.collectionId);
    res.status(204).end();
  });

  bind(CONTRACTS.listKbDocuments, [], async ({ query }, _req, res) => {
    res.json(await kb.listDocuments(tenantContext(res), query));
  });

  bind(CONTRACTS.createKbArticle, [], async ({ body }, _req, res) => {
    const out = await kb.createArticle(tenantContext(res), body);
    res.status(out.deduplicated ? 200 : 201).json(out);
  });

  const upload = CONTRACTS.uploadKbDocument;
  bind(
    upload,
    [kbUpload(upload.upload.field, upload.upload.maxBytes)],
    async ({ body }, _req, res) => {
      const file = res.locals['kbUpload'] as UploadedFile;
      const out = await kb.uploadFile(tenantContext(res), body, file);
      res.status(out.deduplicated ? 200 : 201).json(out);
    },
  );

  bind(CONTRACTS.getKbDocument, [], async ({ params }, _req, res) => {
    res.json(await kb.getDocument(tenantContext(res), params.documentId));
  });

  bind(CONTRACTS.updateKbDocument, [], async ({ params, body }, _req, res) => {
    res.json(await kb.updateDocument(tenantContext(res), params.documentId, body));
  });

  bind(CONTRACTS.deleteKbDocument, [], async ({ params }, _req, res) => {
    await kb.deleteDocument(tenantContext(res), params.documentId);
    res.status(204).end();
  });

  bind(CONTRACTS.publishKbDocument, [], async ({ params }, _req, res) => {
    res.json(await kb.setPublished(tenantContext(res), params.documentId, true));
  });

  bind(CONTRACTS.unpublishKbDocument, [], async ({ params }, _req, res) => {
    res.json(await kb.setPublished(tenantContext(res), params.documentId, false));
  });

  bind(CONTRACTS.listKbDocumentVersions, [], async ({ params }, _req, res) => {
    res.json(await kb.listVersions(tenantContext(res), params.documentId));
  });

  bind(CONTRACTS.getKbDocumentVersion, [], async ({ params }, _req, res) => {
    res.json(await kb.getVersion(tenantContext(res), params.documentId, params.version));
  });

  bind(CONTRACTS.listKbDocumentChunks, [], async ({ params }, _req, res) => {
    res.json(await kb.listChunks(tenantContext(res), params.documentId));
  });

  bind(CONTRACTS.reindexKbDocument, [], async ({ params }, _req, res) => {
    res.status(202).json(await kb.reindexDocument(tenantContext(res), params.documentId));
  });

  bind(CONTRACTS.reindexKb, [], async ({ body }, _req, res) => {
    res.status(202).json(await kb.reindexAll(tenantContext(res), body.scope));
  });

  bind(CONTRACTS.getKbStatus, [], async (_input, _req, res) => {
    res.json(await kb.status(tenantContext(res)));
  });

  bind(CONTRACTS.searchKb, [], async ({ query }, _req, res) => {
    const ctx = tenantContext(res);
    const out = await search.run(ctx.workspaceId, {
      // Agents paste customer text into the search box: minimise it like ticket text (L3).
      query: minimisePii(query.q, 2_000).text,
      k: query.k,
      mode: query.mode,
      ...(query.minScore !== undefined ? { minScore: query.minScore } : {}),
      filters: {
        includeDrafts: query.includeDrafts && kb.canManage(ctx),
        ...(query.visibility ? { visibilities: [query.visibility] } : {}),
        ...(query.collectionId ? { collectionId: query.collectionId } : {}),
      },
    });
    res.json({
      results: out.results,
      mode: out.mode,
      minScore: out.minScore,
      degraded: out.degraded,
      tookMs: out.timings.totalMs,
    });
  });

  bind(CONTRACTS.debugKbSearch, [], async ({ body }, _req, res) => {
    const ctx = tenantContext(res);
    const [out, status] = await Promise.all([
      search.run(ctx.workspaceId, {
        query: minimisePii(body.q, 2_000).text,
        k: body.k,
        mode: body.mode,
        ...(body.minScore !== undefined ? { minScore: body.minScore } : {}),
        filters: {
          includeDrafts: body.includeDrafts,
          ...(body.visibility ? { visibilities: [body.visibility] } : {}),
          ...(body.collectionId ? { collectionId: body.collectionId } : {}),
        },
      }),
      kb.status(ctx),
    ]);
    res.json({
      candidates: out.candidates,
      results: out.results,
      minScore: out.minScore,
      degraded: out.degraded,
      timings: out.timings,
      index: {
        model: out.index.model,
        cachedChunks: out.index.cachedChunks,
        cachedBytes: out.index.cachedBytes,
        staleChunks: status.chunks.stale,
      },
    });
  });
}
