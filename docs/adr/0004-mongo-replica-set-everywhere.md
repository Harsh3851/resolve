# ADR-0004: MongoDB always runs as a replica set

Status: Accepted; amended 28-11-2026 (Phase 0 review H2, M16).

**Context.** SSE fan-out across API instances needs change streams; atomic "write + event"
(outbox) and job enqueueing need multi-document transactions. Both require a replica set.
Local machines have no Docker and no system mongod.

**Decision.** Every environment uses a replica set: dev = single-node RS started by
`npm run dev:mongo` (mongod binary from `mongodb-memory-server`'s cache, port 27018, data in
`.data/mongo`); tests = `MongoMemoryReplSet`; compose/CI = `mongo:7.0 --replSet rs0` with
auth and a keyfile; production = Atlas or a 3-node RS with credentials and TLS (enforced by
config unless `MONGO_ALLOW_PLAINTEXT=true`). mongod version pinned via
`MONGOMS_VERSION=7.0.24`. Connection strings use `replicaSet=rs0` (`directConnection=true`
for the single local node).

Mongoose global options: `strictQuery: 'throw'` and `strict: 'throw'` (unknown filter keys
and fields throw instead of being stripped silently), `sanitizeFilter: true`, and
`bufferCommands: false` on the connection (fail fast while disconnected). The tenancy plugin
(ADR-0007) is registered globally.

**Consequences.** Dev/prod parity for transactions and change streams. Slightly slower test
start (~1-2 s per suite). Typos in filters surface as errors in tests rather than as widened
queries in production.
