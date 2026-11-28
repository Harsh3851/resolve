# ADR-0005: ULID identifiers

Status: Accepted; amended 28-11-2026 (Phase 0 review M15).

**Context.** IDs cross two stores, appear in URLs, and must not be enumerable. Auto-increment
integers leak volume and invite IDOR probing; UUIDv4 fragments InnoDB clustered indexes.

**Decision.** MySQL primary keys and all cross-store references (`workspaceId`, `userId`,
`endpointId`) are ULIDs stored as `CHAR(26) CHARACTER SET ascii COLLATE ascii_bin`
(time-ordered, URL-safe, 1 byte per character, byte-wise comparison). Token hashes are
`BINARY(32)`. Emails use `utf8mb4_0900_as_ci` (case-insensitive, accent-sensitive, NFC-
normalised). Mongo `_id` stays `ObjectId` (also time-ordered). Human-facing ticket numbers
are a separate per-workspace sequence (`counters`), never used for authorisation.

**Consequences.** Index locality close to auto-increment; 26-byte keys instead of 8, not the
104 bytes a utf8mb4 `char(26)` would reserve. Ordering by id approximates creation order.
Authorisation still never relies on id secrecy.
