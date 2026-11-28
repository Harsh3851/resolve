# ADR-0009: Mongo-backed job queue and transactional outbox

Status: Accepted; amended 28-11-2026 (Phase 0 review M13, L12).

**Context.** Triage, drafts, embeddings, mail and webhook deliveries must run async with
retries. The fixed stack has no Redis; adding one only for queues adds an operational
dependency.

**Decision.** A `jobs` system collection with lease-based claiming (`findOneAndUpdate` on
`status=queued, runAt<=now` setting `lockedBy`, a fresh `leaseToken` and `lockedUntil`;
heartbeat extends the lease; expired leases are reclaimed), exponential backoff with equal
jitter (shared helper with webhooks), `maxAttempts` then `dead`, optional unique
`idempotencyKey`.

- Fairness: priority classes `interactive` (triage, draft, mail, action) and `bulk` (kb.*,
  analytics, purge); a per-workspace concurrency cap per class (default 4) and round-robin
  claiming across workspaces, so one tenant's bulk import cannot starve the others.
- Fencing: completion is `findOneAndUpdate({ _id, lockedBy: me, leaseToken, status: 'running' })`;
  a miss means the lease was lost and the outcome is discarded. Side effects are idempotent.
- Indexes: `{status, priorityClass, runAt}` (claim), `{status, lockedUntil}` (reclaim),
  `{idempotencyKey}` unique partial.
- Outbox: domain writes and their events/jobs are committed in one Mongo transaction, so no
  event or job is lost or emitted for a rolled-back change.

**Consequences.** Throughput target (hundreds of jobs/s) is well within Mongo's capacity.
Queue metrics come from simple aggregations. Phase 4 adds a noisy-neighbour test (one tenant
enqueues thousands of `kb.embed` jobs; another tenant's triage still runs within budget). If
throughput needs exceed this, the `JobQueue` interface allows swapping to BullMQ/Redis or a
cloud queue.
