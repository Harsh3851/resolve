# Architecture Decision Records

Format: Context, Decision, Consequences. Status is Accepted unless stated. A decision is
changed only by a new ADR that supersedes the old one (update the old one's status line).

| ADR                                                  | Decision                                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [0001](0001-monorepo-npm-workspaces.md)              | Monorepo with npm workspaces and a shared zod package                                                                               |
| [0002](0002-polyglot-persistence.md)                 | MySQL for tenancy/identity/config, MongoDB for ticket and AI documents                                                              |
| [0003](0003-kysely-for-mysql.md)                     | Kysely + Kysely Migrator for MySQL                                                                                                  |
| [0004](0004-mongo-replica-set-everywhere.md)         | MongoDB always runs as a replica set (dev, test, CI, prod)                                                                          |
| [0005](0005-ulid-identifiers.md)                     | ULIDs (`ascii_bin`) for ids, `BINARY(32)` hashes, normalised `utf8mb4_bin` emails (MySQL + TiDB)                                    |
| [0006](0006-auth-tokens-and-csrf.md)                 | Short JWT access token + rotating refresh cookie with reuse detection; CSRF strategy; always one origin                             |
| [0007](0007-tenancy-enforcement.md)                  | Tenancy enforced by middleware, an AsyncLocalStorage scope, audited system scope, repositories and runtime Mongoose + Kysely guards |
| [0008](0008-sse-for-realtime.md)                     | SSE (fetch-based client) over WebSockets; change-stream fan-out                                                                     |
| [0009](0009-mongo-job-queue-and-outbox.md)           | Mongo-backed job queue and transactional outbox, no Redis                                                                           |
| [0010](0010-ai-provider-chain.md)                    | AI provider chain with consent, provider allowlist (Groq default), PII masking, breakers, cache, quotas                             |
| [0011](0011-local-embeddings-brute-force-vectors.md) | Workers AI embeddings in production (transformers.js dev/test) + workspace-prefiltered brute-force vector search                    |
| [0012](0012-rate-limiting.md)                        | Layered rate limiting: client IP from the verified proxy header, coarse per-IP (/56) ceiling, per-user/workspace primary limits     |
| [0013](0013-webhook-signing-and-delivery.md)         | Provider-specific inbound auth before parsing; HMAC-signed outbound webhooks, equal-jitter backoff, dead letter                     |
| [0014](0014-evals-in-ci.md)                          | Deterministic evals in CI (local retrieval + recorded LLM responses), live nightly                                                  |
| [0015](0015-angular-19-compensating-controls.md)     | Stay on Angular 19.2 with compensating controls (CSP + Trusted Types, lint bans, audit exceptions)                                  |
| [0016](0016-deployment-topology.md)                  | Free-tier deployment: Cloudflare Pages + Function proxy (one origin), proxied-only Render API, TiDB, Atlas                          |
| [0017](0017-api-keys-of-departed-members.md)         | API keys of removed, departed or demoted members (and of a reset account) are revoked with the change                               |
| [0018](0018-outbound-mail-abuse-controls.md)         | Outbound-mail abuse controls for the shared free Gmail sender: partitions, per-tenant floors, fair shares, operator kill switch     |
| [0019](0019-widget-ai-answers.md)                    | AI-first widget chat: autonomous answers only when every sentence is grounded and judged supported, otherwise human handover        |
| [0020](0020-gmail-api-mail-transport.md)             | Outbound mail over the Gmail API (HTTPS, OAuth refresh token, gmail.send) because Render free blocks SMTP ports                     |
| [0022](0022-attachment-content-in-gridfs.md)         | Attachment content in GridFS: PNG/JPEG/WebP/PDF up to 2 MB, magic-byte typed, quota-charged, sandboxed authenticated downloads      |
| [0023](0023-file-display-visitor-reads.md)           | File thumbnails and viewers (CSP img-src blob:), file-only messages, visitor reads of their own files                               |
| [0024](0024-notification-centre.md)                  | Notification centre: per-member feed written by outbox jobs, recipient-scoped SSE events, one realtime hub per tab                  |
