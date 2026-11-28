# ADR-0012: Layered rate limiting

**Context.** Abuse vectors: credential stuffing, scraping, widget spam, AI cost exhaustion.
Limits must apply per IP, per user and per workspace.

**Decision.** `express-rate-limit` via `createRateLimiter({ name, key, windowMs, limit })`,
violations reported through the central error handler (`429 RATE_LIMITED`, IETF
`RateLimit`/`RateLimit-Policy` headers, `Retry-After`). Layers: global per IP (300/min,
Phase 0), per user (600/min) and per workspace (3000/min) after authentication (Phase 2),
stricter auth/inbound/widget limits, and AI daily quotas (ADR-0010). Probes are exempt.
Store: in-process memory while one API instance runs (Phase 0-8). Before horizontal scaling
(Phase 9) a Mongo-backed store (TTL collection with atomic `$inc`) replaces it; the limiter
factory already accepts a `store`.

**Consequences.** Until Phase 9 limits reset on restart and are per instance; acceptable for
single-instance deployments and documented as a scale-out gate. `TRUST_PROXY` must match the
real proxy hop count or per-IP limits key on the proxy address.
