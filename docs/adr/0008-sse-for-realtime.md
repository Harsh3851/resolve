# ADR-0008: Server-Sent Events for realtime

**Context.** Realtime traffic is server -> client (new tickets, messages, drafts, status
changes). Client -> server actions are ordinary REST calls that need validation, auth and
rate limits anyway.

**Decision.** SSE at `/api/v1/workspaces/:wid/events`, not WebSockets.

- Plain HTTP: works through nginx/CDNs, HTTP/2 multiplexed, same auth/rate-limit/logging
  middleware, no sticky sessions or upgrade handling.
- Built-in resumption semantics: `id:` + `Last-Event-ID`, replayed from the `events`
  collection (per-workspace monotonic `seq`, 24 h retention, `reset` event beyond).
- Client: fetch + ReadableStream parser in Angular (not native `EventSource`) so the bearer
  token goes in a header (never in URLs/logs) and 401 triggers refresh + reconnect with
  backoff and jitter.
- Fan-out: one Mongo change stream per instance on `events` inserts, dispatched to local
  subscribers; heartbeats every 25 s; per-user and per-instance connection caps.

**Consequences.** One long-lived HTTP connection per tab (HTTP/2 removes the 6-connection
limit). If bidirectional low-latency features (typing indicators, co-editing) are added,
revisit with a WebSocket ADR; the event log design carries over.
