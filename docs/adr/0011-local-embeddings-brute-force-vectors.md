# ADR-0011: Embeddings provider and workspace-prefiltered brute-force vector search

Status: Accepted; amended 28-11-2026 (Phase 0 review M14, L12; Phase 0 re-review N1) and
29-11-2026 (Phase 4 implementation notes below).

**Context.** Embeddings must be free and private; Atlas Vector Search is unavailable locally
and in CI; KBs of small companies are small (hundreds to low thousands of chunks). Production
runs on a 512 MB Render instance (ADR-0016), which cannot hold an ONNX model plus the API.

**Decision.**

- Embeddings behind an `EmbeddingProvider` interface, same model everywhere (bge-small-en-v1.5,
  384 dims, checked on every response): production uses Cloudflare Workers AI
  `@cf/baai/bge-small-en-v1.5` (no ML in the API process; production config rejects the local
  provider); dev/test/CI use transformers.js `Xenova/bge-small-en-v1.5` (quantised ONNX,
  pinned revision) in a `worker_threads` pool. Vectors L2-normalised, stored as float32
  BinData in `kb_chunks` with `embeddingModel`. Retrieval queries built from ticket text are
  PII-minimised first (ADR-0010).
- Search: the workspace's vectors live in a `Float32Array` matrix on a `SharedArrayBuffer`;
  dot-product top-k runs in a worker thread (never on the event loop); results are fused with
  Mongo `$text` results by reciprocal rank fusion. Matrices sit in an LRU with a byte cap
  (64 MB in production) and are updated incrementally per document version (no full reload on each KB edit).
- Budget: <= 20 000 chunks per workspace (~30 MB). Above it, ingestion is **blocked** with a
  clear error until the Atlas `$vectorSearch` implementation of `VectorIndex` is enabled.
- Rejected for now: sqlite-vec/hnswlib (extra native index to keep consistent with Mongo),
  pgvector (another database), hosted vector DBs (cost, data residency).

**Consequences.** Exact (not approximate) recall, zero extra infrastructure, deterministic
retrieval evals in CI (local provider). Memory budget on the 512 MB instance: Node heap capped
at 400 MB (`--max-old-space-size=400`), RSS target < 480 MB, no model in process, LRU 64 MB;
re-baselined from the Phase 4 measurement. Workers AI free daily neurons bound embedding
throughput; bulk ingestion is a `bulk` job class (ADR-0009). Model change requires re-embedding
(tracked by `embeddingModel`).

**Phase 4 implementation notes (29-11-2026).** Both providers use CLS pooling (Workers AI's
`pooling: "cls"`; its default `mean` would not match the local model). The model id stored per
chunk is `baai/bge-small-en-v1.5:cls`; search loads only chunks with the current id and the
backfill re-embeds the rest. Queries are embedded without bge's instruction prefix (better on
the eval). Fusion is weighted RRF with a cosine floor; after the Phase 4 review the values
were re-chosen on a tune split only (text 0.1, floor 0.70) and are provisional until Phase 8. Production without
Cloudflare credentials boots, but indexing fails per document with a clear error and search
degrades to text-only; production with the local provider fails at boot. Measured: 29.3 MiB of
vectors at 20 000 chunks; see docs/PROGRESS.md (Phase 4) for latency and RSS.

**Phase 4 review amendments (30-11-2026).** The matrix cache is keyed by (workspace, embedding
model) and reloads a document whenever its flip counter `index.indexSeq` changes, so a model
backfill at the same version is picked up at once and old-model rows never stay in a matrix.
Cold loads are serialised process-wide and stream rows from a cursor straight into a pre-sized
shared matrix (exact `(document, version)` pairs in the query). Each workspace has a daily
embedding quota (`KB_EMBED_DAILY_CHUNKS`, default 20 000 chunks).

**Release fixes (01-12-2026).** The daily caps now fit the Workers AI free allocation (10 000
neurons/day, about 15 500 bge-small chunks): 3 000 chunks per workspace, 4 000 per owner account
across all its workspaces (`KB_EMBED_OWNER_DAILY_CHUNKS`, so one account cannot spend the platform
cap through several workspaces) and 12 000 for the platform (`KB_EMBED_PLATFORM_DAILY_CHUNKS`).
The rest is headroom for query embeddings, which are not counted. Reservations run workspace,
then owner, then platform, and a refusal at any step gives back what the earlier steps took.
Review fixes (02-12-2026): an attempt that fails before its chunks are stored (a transient
Workers AI error, a storage refusal, a lost lease) gives all its units back, so the counters
charge successful indexing once instead of once per retry; the provider calls of a failing job
are bounded by its five attempts. The storage pre-check also covers the owner's aggregate (a
readable "owner ... allowance shared by all their workspaces" error instead of the workspace
one), and the first two reservations of a day no longer refuse each other on the upsert race.
