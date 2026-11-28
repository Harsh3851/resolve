# ADR-0009: Mongo-backed job queue and transactional outbox

**Context.** Triage, drafts, embeddings, mail and webhook deliveries must run async with
retries. The fixed stack has no Redis; adding one only for queues adds an operational
dependency.

**Decision.** A `jobs` collection with lease-based claiming (`findOneAndUpdate` on
`status=queued, runAt<=now`, `lockedUntil` lease + heartbeat, reclaim of expired leases),
exponential backoff with full jitter, `maxAttempts` then `dead`, optional unique
`idempotencyKey`. Domain writes and their events/jobs are committed in one Mongo transaction
(outbox), so no event or job is lost or emitted for a rolled-back change. Handlers are
idempotent.

**Consequences.** Throughput target (hundreds of jobs/s) is well within Mongo's capacity.
Queue metrics come from simple aggregations. If throughput needs exceed this, the `JobQueue`
interface allows swapping to BullMQ/Redis or a cloud queue.
