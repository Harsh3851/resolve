# ADR-0005: ULID identifiers

Status: Accepted; amended 28-11-2026 (Phase 0 review M15; Phase 0 re-review N1).

**Context.** IDs cross two stores, appear in URLs, and must not be enumerable. Auto-increment
integers leak volume and invite IDOR probing; UUIDv4 fragments InnoDB clustered indexes.

**Decision.** MySQL primary keys and all cross-store references (`workspaceId`, `userId`,
`endpointId`) are ULIDs stored as `CHAR(26) CHARACTER SET ascii COLLATE ascii_bin`
(time-ordered, URL-safe, 1 byte per character, byte-wise comparison). Token hashes are
`BINARY(32)`. Emails are stored normalised (trim, Unicode NFC, then lower-case) in
`VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` with a unique index: case-insensitive
through normalisation, accent-sensitive through binary comparison. This replaces the earlier
`utf8mb4_0900_as_ci` choice because TiDB (production, ADR-0016) does not support that
collation; the normalised-binary form behaves identically on MySQL 8 and TiDB. Every email
lookup applies the same normalisation. Mongo `_id` stays `ObjectId` (also time-ordered). Human-facing ticket numbers
are a separate per-workspace sequence (`counters`), never used for authorisation.

**Consequences.** Index locality close to auto-increment; 26-byte keys instead of 8, not the
104 bytes a utf8mb4 `char(26)` would reserve. Ordering by id approximates creation order.
Authorisation still never relies on id secrecy.
