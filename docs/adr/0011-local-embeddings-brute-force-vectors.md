# ADR-0011: Local embeddings and workspace-prefiltered brute-force vector search

**Context.** Embeddings must be free and private; Atlas Vector Search is unavailable locally
and in CI; KBs of small companies are small (hundreds to low thousands of chunks).

**Decision.**

- Embeddings: transformers.js `Xenova/bge-small-en-v1.5` (384 dims, quantised ONNX, pinned
  revision), run in a `worker_threads` pool; vectors L2-normalised, stored as float32 BinData
  in `kb_chunks` with `embeddingModel`; model files baked into the image.
- Search: load the workspace's vectors into an in-process `Float32Array` matrix (LRU across
  workspaces, invalidated by KB version), dot-product top-k, fused with Mongo `$text` results
  by reciprocal rank fusion.
- Budget: <= 20 000 chunks per workspace (~30 MB); exceeding it is blocked with a clear error
  until the Atlas `$vectorSearch` implementation of `VectorIndex` is enabled.
- Rejected for now: sqlite-vec/hnswlib (extra native index to keep consistent with Mongo),
  pgvector (another database), hosted vector DBs (cost, data residency).

**Consequences.** Exact (not approximate) recall, zero extra infrastructure, deterministic
retrieval evals in CI. Memory per instance grows with active workspaces (LRU-capped).
Model change requires re-embedding (tracked by `embeddingModel`).
