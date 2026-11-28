# ADR-0011: Local embeddings and workspace-prefiltered brute-force vector search

Status: Accepted; amended 28-11-2026 (Phase 0 review M14, L12).

**Context.** Embeddings must be free and private; Atlas Vector Search is unavailable locally
and in CI; KBs of small companies are small (hundreds to low thousands of chunks).

**Decision.**

- Embeddings: transformers.js `Xenova/bge-small-en-v1.5` (384 dims, quantised ONNX, pinned
  revision), run in a `worker_threads` pool; vectors L2-normalised, stored as float32 BinData
  in `kb_chunks` with `embeddingModel`; model files baked into the image.
- Search: the workspace's vectors live in a `Float32Array` matrix on a `SharedArrayBuffer`;
  dot-product top-k runs in a worker thread (never on the event loop); results are fused with
  Mongo `$text` results by reciprocal rank fusion. Matrices sit in an LRU with a 128 MB byte
  cap and are updated incrementally per document version (no full reload on each KB edit).
- Budget: <= 20 000 chunks per workspace (~30 MB). Above it, ingestion is **blocked** with a
  clear error until the Atlas `$vectorSearch` implementation of `VectorIndex` is enabled.
- Rejected for now: sqlite-vec/hnswlib (extra native index to keep consistent with Mongo),
  pgvector (another database), hosted vector DBs (cost, data residency).

**Consequences.** Exact (not approximate) recall, zero extra infrastructure, deterministic
retrieval evals in CI. Memory is bounded by the LRU cap; the API memory budget is provisional
(768 MB) until a Phase 4 measurement re-baselines it. Model change requires re-embedding
(tracked by `embeddingModel`).
