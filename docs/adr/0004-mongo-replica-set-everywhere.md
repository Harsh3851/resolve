# ADR-0004: MongoDB always runs as a replica set

**Context.** SSE fan-out across API instances needs change streams; atomic "write + event"
(outbox) and job enqueueing need multi-document transactions. Both require a replica set.
Local machines have no Docker and no system mongod.

**Decision.** Every environment uses a replica set: dev = single-node RS started by
`npm run dev:mongo` (mongod binary from `mongodb-memory-server`'s cache, port 27018, data in
`.data/mongo`); tests = `MongoMemoryReplSet`; compose/CI = `mongo:7.0 --replSet rs0`;
production = Atlas or a 3-node RS. mongod version pinned via `MONGOMS_VERSION=7.0.24`.
Connection strings use `replicaSet=rs0` (`directConnection=true` for the single local node).

**Consequences.** Dev/prod parity for transactions and change streams. Slightly slower test
start (~1-2 s per suite). Mongoose global options `strictQuery` and `sanitizeFilter` are on.
