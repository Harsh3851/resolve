# ADR-0008: Server-Sent Events for realtime

Status: Accepted; amended 28-11-2026 (Phase 0 review M11, M12, L10).

**Context.** Realtime traffic is server -> client (new tickets, messages, drafts, status
changes). Client -> server actions are ordinary REST calls that need validation, auth and
rate limits anyway.

**Decision.** SSE at `/api/v1/workspaces/:wid/events`, not WebSockets.

- Plain HTTP: works through nginx/CDNs, HTTP/2 multiplexed, same auth/rate-limit/logging
  middleware, no sticky sessions or upgrade handling.
- Built-in resumption semantics: `id:` + `Last-Event-ID`, replayed from the `events`
  collection (per-workspace monotonic `seq`, 24 h retention, `reset` event beyond).
- Sequence allocation: `seq` is incremented on the `counters` document `<ws>:events`
  **inside** the same transaction as the change and its `events` insert. Writes within a
  workspace therefore serialise and commit order equals `seq` order, so replay by `seq` never
  skips an event that committed late. Write conflicts (`TransientTransactionError`) get
  bounded retries (5, with jitter). Accepted because per-workspace write rates are low; Phase 3
  load-tests it and adds a negative test interleaving two concurrent transactions.
- Client: fetch + ReadableStream parser in Angular (not native `EventSource`) so the bearer
  token goes in a header (never in URLs/logs) and 401 triggers refresh + reconnect with
  backoff and jitter.
- Fan-out: one Mongo change stream per instance on `events` inserts, dispatched to local
  subscribers; heartbeats every 25 s; per-user and per-instance connection caps. System
  events (`membership.changed`, `user.disabled`, `workspace.deleted`) use the same stream to
  close affected streams on every instance.
- Stream resilience: transient errors resume from the in-memory resume token
  (`startAfter`). If resuming fails, or after an instance restart, local SSE streams are
  closed and clients replay from `events` with `Last-Event-ID`, so resume tokens are not
  persisted.

**Consequences.** One long-lived HTTP connection per tab. Production must terminate TLS with
HTTP/2 in front of nginx (HTTP/1.1 allows only 6 connections per origin, so the 7th tab would
stall); the compose stack is HTTP/1.1 and is for development only. Phase 3 adds a multi-tab
SSE test. If bidirectional low-latency features (typing indicators, co-editing) are added,
revisit with a WebSocket ADR; the event log design carries over.
