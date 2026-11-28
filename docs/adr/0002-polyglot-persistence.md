# ADR-0002: MySQL + MongoDB split

**Context.** Identity, membership, invites, API keys, SLAs, webhook endpoints and quotas are
small, highly relational and need uniqueness constraints and row-level transactions. Tickets,
message threads, KB chunks with embeddings, AI drafts/audit and events are document-shaped,
append-heavy, schema-evolving and large.

**Decision.** MySQL 8 is the system of record for tenancy, identity, configuration and usage
counters. MongoDB stores tickets, messages, KB documents/chunks + embeddings, AI drafts,
agent actions, audit logs, events and jobs. Every tenant-owned row/document carries
`workspaceId`. MySQL is authoritative for existence of workspaces/users; Mongo data is
deleted asynchronously by a purge job after a workspace soft delete.

**Consequences.** No cross-store transactions: flows are designed so a Mongo write never
depends on an uncommitted MySQL write (config is read, not co-written). Two backup/restore
procedures and two test fixtures. Analytics joins happen in application code with
`workspaceId` as the only join key.
