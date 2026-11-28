# ADR-0005: ULID identifiers

**Context.** IDs cross two stores, appear in URLs, and must not be enumerable. Auto-increment
integers leak volume and invite IDOR probing; UUIDv4 fragments InnoDB clustered indexes.

**Decision.** MySQL primary keys and all cross-store references (`workspaceId`, `userId`,
`endpointId`) are ULIDs stored as `char(26)` (ASCII, time-ordered, URL-safe). Mongo `_id`
stays `ObjectId` (also time-ordered). Human-facing ticket numbers are a separate per-workspace
sequence (`counters`), never used for authorisation.

**Consequences.** Index locality close to auto-increment; 26-byte keys instead of 8. Ordering
by id approximates creation order. Authorisation still never relies on id secrecy.
