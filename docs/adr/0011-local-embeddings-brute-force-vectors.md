# ADR-0011: Embeddings provider and workspace-prefiltered brute-force vector search

Status: Accepted; amended 28-11-2026 (Phase 0 review M14, L12; Phase 0 re-review N1).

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
