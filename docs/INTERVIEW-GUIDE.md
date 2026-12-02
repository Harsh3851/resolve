# Interview guide

How to explain Resolve in an interview: what it is, how it works, the hard parts, the mistakes
and the numbers. Every number here comes from a measurement recorded in
[PROGRESS.md](PROGRESS.md), the eval baselines in `apps/api/evals/` or a review in
[reviews/](reviews/). If a number is not in this guide, do not quote one. Long-form notes per
phase are in [LEARNING.md](LEARNING.md). Paths below are relative to `apps/api/src/` unless they
start with `apps/`, `docs/` or `scripts/`.

## Contents

1. [The 2-minute pitch](#1-the-2-minute-pitch)
2. [Architecture walkthrough](#2-architecture-walkthrough)
3. [Deep dives](#3-deep-dives)
4. [Numbers you can quote](#4-numbers-you-can-quote)
5. [Mistakes I made and fixed](#5-mistakes-i-made-and-fixed)
6. [What I would do next](#6-what-i-would-do-next)
7. [Live demo script (5 minutes)](#7-live-demo-script-5-minutes)
8. [How the project was built](#8-how-the-project-was-built)

## 1. The 2-minute pitch

> Resolve is a multi-tenant AI support desk for small companies. Customer emails and chat
> messages become tickets on a live board. An AI layer triages each ticket (category, priority,
> sentiment, language) and drafts a reply that cites the company's own knowledge base. A human
> always approves before anything AI-written is sent, and any action the AI proposes, like a
> refund, needs approval too.
>
> The stack is Angular 19 on Cloudflare Pages, an Express 5 API in TypeScript, MySQL (TiDB in
> production) for relational data and MongoDB for tickets, events and the job queue. It is built
> to run on free tiers: one 512 MB instance, so there is no Redis and no ML model in the API
> process. That forced most of the interesting decisions: a job queue and transactional outbox
> on MongoDB, brute-force vector search in a worker thread instead of a vector database, and
> embeddings from Cloudflare Workers AI.
>
> The parts I can go deep on are tenant isolation enforced in the data layer, refresh-token
> rotation with reuse detection, realtime updates over SSE with replay, inbound email that
> survives hostile messages, and the AI safety layer: prompt-injection defences, sentence-level
> grounding checks and a review gate that cannot be bypassed. Quality is gated in CI: about 950
> integration tests on real MySQL and MongoDB, 110 end-to-end tests, and an eval gate that fails
> the build if retrieval or AI quality drops below the committed baseline.

Short version (30 seconds): "A multi-tenant support desk where AI triages tickets and drafts
cited replies, but a human approves everything. Free-tier constraints shaped the architecture,
and every phase passed an independent security and quality review."

## 2. Architecture walkthrough

```mermaid
flowchart LR
  subgraph Browser
    SPA["Angular 19 SPA<br/>(Signals, standalone)"]
    W["Chat widget<br/>(Shadow DOM, widget.js)"]
  end
  subgraph CF["Cloudflare"]
    Pages["Pages: static app + _headers<br/>(CSP, Trusted Types)"]
    Fn["Pages Function proxy<br/>/api/* -> API<br/>shared secret, client IP,<br/>spoofed headers stripped"]
    WAI["Workers AI<br/>bge-small-en-v1.5 embeddings"]
  end
  subgraph Render["Render free, 512 MB"]
    API["Express 5 API<br/>tenant scope (AsyncLocalStorage)"]
    Runner["Job runner<br/>(same process)"]
    Hub["SSE hub"]
    VI["Vector search<br/>(worker thread, SharedArrayBuffer)"]
  end
  MySQL[("TiDB / MySQL<br/>identity, tickets meta,<br/>AI settings, analytics")]
  Mongo[("MongoDB Atlas<br/>messages, events (outbox),<br/>jobs, KB chunks")]
  LLM["LLM chain<br/>Groq -> Gemini -> Workers AI<br/>(only allowed providers)"]
  IMAP["Gmail IMAP / SMTP"]
  Hooks["Customer webhook<br/>endpoints"]

  SPA --> Pages
  SPA -- "same origin /api" --> Fn --> API
  W -- "public key + origin check" --> API
  API --> MySQL
  API --> Mongo
  Mongo -- "outbox events, jobs" --> Runner
  Runner --> LLM
  Runner --> WAI
  Runner --> Hooks
  Runner <--> IMAP
  Mongo -- "events" --> Hub -- "SSE + Last-Event-ID" --> SPA
  API --> VI
```

Walk it in this order:

1. **One origin.** The browser only talks to the Pages host. A Pages Function
   (`apps/web/functions/_lib/proxy.ts`) forwards `/api/*` to Render with a shared secret and the
   real client IP, and strips any forwarding headers the client sent. The API refuses requests
   without the secret (`http/middleware/proxy-gate.ts`). Result: first-party `SameSite=Strict`
   cookies and no CORS for the app (ADR-0016).
2. **Request scope.** Auth middleware resolves the user and workspace and enters a tenant scope
   in `AsyncLocalStorage` (`infra/tenancy/context.ts`). Every repository below reads the tenant
   from there, and the database plugins refuse queries without it.
3. **Two databases, by shape of data.** MySQL for relational, constraint-heavy data (users,
   memberships, ticket metadata, SLA, analytics rollups). MongoDB for documents and logs
   (messages, events, jobs, KB chunks and their vectors). ADR-0002.
4. **Writes emit events in the same transaction** (`infra/mongo/outbox.ts`). Events feed SSE,
   webhooks and AI jobs, so nothing is lost when the process dies between "saved" and "queued".
5. **Background work** runs on a Mongo job queue in the same process (`infra/jobs/queue.ts`,
   `infra/jobs/runner.ts`): IMAP polling, mail sending, triage, drafts, embeddings, webhook
   deliveries, analytics.
6. **AI** goes through one gateway (`modules/ai/gateway.ts`): consent check, quota, PII redaction,
   cache, provider chain with circuit breakers, call log.

Why this shape: the free tier gives one small instance and no Redis. Keeping the queue, events
and realtime on MongoDB means one fewer service to run, and the `JobQueue` interface allows a
swap to BullMQ or a cloud queue later (ADR-0009).

## 3. Deep dives

Each deep dive follows: problem, what I built, key decision and trade-off, how it is tested,
likely follow-up questions.

### 3.1 Multi-tenancy

**Problem.** Many companies share one database. One missed `WHERE workspace_id = ?` leaks one
customer's tickets to another, and code review alone does not catch that reliably.

**What I built.** Isolation enforced below the application code (ADR-0007):

- The tenant lives in `AsyncLocalStorage` for the whole request or job (`infra/tenancy/context.ts`).
- A Kysely plugin (`infra/mysql/tenant-guard.ts`) inspects each compiled query: any query on a
  tenant table without the tenant predicate throws.
- A Mongoose plugin (`infra/mongo/tenancy-plugin.ts`) adds the tenant filter to queries,
  updates, deletes and aggregates, and refuses operators that would widen it (`$in`, `$ne`,
  `$exists` on `workspaceId`).
- `runAsSystem(reason)` turns the guards off for platform work. It is lint-restricted to
  `infra/**` and files named `system-repository.ts`, and every call is audited with its reason
  and call site.
- Lint bans raw driver access (`.collection`, `connection.db`, including computed and
  destructured forms).

**Key decision and trade-off.** Guards in the data layer instead of "remember to filter". The
cost is some friction: legitimate cross-tenant lookups (finding a membership by user id before a
workspace is known) have to be written as explicit, audited system lookups
(`infra/tenancy/system-lookup.ts`).

**Bypasses found and fixed** (Phase 0 review and re-review, `docs/reviews/phase-0.md`):

- `strictQuery: true` silently drops unknown filter keys, so a typo like `workspaceID` turned a
  scoped query into `{}`, a cross-tenant query (H2).
- The first plugin only checked that `workspaceId` was present, so `{ $in: [A, B] }` passed, and
  some Mongoose paths (`bulkWrite`, `insertMany`, `distinct`) had no hook (H4).
- A CTE named like a tenant table (`with memberships as (select * from memberships) ...`) turned
  the Kysely guard off for the whole query (N2). CTE names equal to a registered table are now
  rejected.
- Document `save()` filtered by `_id` only: hydrating a foreign `_id` and saving overwrote another
  tenant's document (N3). Fixed with `shardKey: { workspaceId: 1 }`, so document writes include
  the tenant.

**How it is tested.** Every tenant-owned endpoint has a cross-tenant negative test (the plan's
"XT" rule: another tenant's id returns 404 and leaks nothing). The Phase 3 authorisation matrix
alone is 120 tests. Guard bypass attempts (CTE shadowing, forged `_id`, widening operators) have
their own tests.

**Follow-ups.**

- _Why not one database per tenant?_ Free tiers give one database; per-tenant schemas multiply
  migrations and connections. Shared tables with enforced scoping is the standard SaaS trade-off.
- _What if someone calls `runAsSystem` carelessly?_ Lint limits where it can be imported, and each
  call is logged with reason, call site and request id, so it is reviewable.
- _Row-level security?_ MySQL and TiDB do not have Postgres-style RLS, so the guard plays that role
  in the query builder.

### 3.2 Authentication

**Problem.** Sessions must survive reloads without putting long-lived tokens where XSS can read
them, and the cookie-based refresh endpoint is a CSRF target.

**What I built** (ADR-0006, `modules/auth/`):

- Access token: JWT, 15 minutes, kept in memory only, sent as a Bearer header.
- Refresh token: opaque 256-bit value in an `httpOnly`, `Secure`, `SameSite=Strict` cookie scoped
  to `/api/v1/auth`. Only its SHA-256 is stored. Each use rotates it inside one transaction
  (`SELECT ... FOR UPDATE`).
- Reuse detection: presenting an already-rotated token revokes the whole token family and is
  audited. A 10-second grace window (same user agent and network prefix) covers two tabs
  refreshing at once.
- CSRF on refresh and logout: strict `Origin` check plus a double-submit token in a `__Host-`
  cookie that is an HMAC of the token family, so it cannot be planted or reused across sessions.
- Passwords: argon2id behind a concurrency semaphore (2 on the 512 MB instance), so a login flood
  cannot exhaust memory. A full queue answers 503 with `Retry-After`.

**Key decision and trade-off.** Same-origin proxy instead of cross-site cookies. It costs a hop
through the Pages Function, but avoids `SameSite=None` cookies and CORS entirely.

**How it is tested.** Integration tests cover rotation, family revocation on reuse, the grace
window, CSRF failures and duplicate cookie names (treated as an attack: 400 and both cleared).
The review probes for account enumeration (registered and unregistered emails must look the same
under load) are recorded in `docs/reviews/phase-2.md`.

**Follow-ups.**

- _Why not keep the JWT in localStorage?_ Any XSS could read it. In memory plus a short lifetime
  limits theft to 15 minutes; the refresh cookie is unreadable from JavaScript.
- _What happens when a refresh fails with a 503?_ Nothing is thrown away. Only an explicit "session
  ended" answer signs the user out; network errors and 5xx are retried (Phase 2 web review H1).

### 3.3 Job queue, transactional outbox and fair claiming

**Problem.** Triage, drafts, mail, embeddings and webhooks must run in the background with
retries, there is no Redis, and one busy tenant must not starve the others.

**What I built** (ADR-0009, `infra/jobs/queue.ts`, `infra/mongo/outbox.ts`):

- Jobs are Mongo documents claimed with `findOneAndUpdate` that sets a lease (`lockedBy`,
  `leaseToken`, `lockedUntil`). A heartbeat extends the lease; expired leases are reclaimed.
- Fencing: completion only succeeds if `leaseToken` still matches, so a worker that lost its lease
  cannot overwrite the new owner's result.
- Retries with exponential backoff and equal jitter, then a dead-letter state.
- Outbox: a domain write and its events and jobs commit in one Mongo transaction, with a
  per-workspace event sequence number.
- Fair claiming: a reserved system lane (IMAP polls, SLA scans) is claimed first; workspaces
  already running their cap (4 per class) are skipped; claiming walks workspaces round-robin.
- `DeferJobError` reschedules the same job instead of creating a new one when a target is busy.

**Key decision and trade-off.** Mongo instead of a dedicated queue. It is slower than Redis, but
the expected load (hundreds of jobs per second at most) fits, and it saves a service on a
free-tier budget.

**How it is tested.** Fencing and lease-loss tests; a noisy-neighbour test where one tenant
enqueues thousands of embedding jobs and another tenant's triage still runs (it asserts the order
of job starts, not wall-clock time, so it does not flake).

**Follow-ups.**

- _Exactly-once?_ No: at-least-once delivery with idempotent side effects (idempotency keys,
  fencing). Exactly-once across an external system is not achievable; idempotency is.
- _Why the outbox?_ Without it, a crash between "ticket saved" and "job queued" loses the job,
  or a rolled-back write still emits its event.
- _What went wrong here?_ See mistakes 5.4 and 5.6: fairness that only looked at the 1000 oldest
  jobs, and deferrals that created a new job document every few seconds.

### 3.4 Realtime: SSE with Last-Event-ID replay

**Problem.** Agents need the board to update live, survive reconnects without missing events,
and the server has 512 MB.

**What I built** (ADR-0008, `modules/realtime/`):

- Server-Sent Events over `fetch` (native `EventSource` cannot send the Bearer header).
- Each event has the per-workspace sequence number as its id. On reconnect the client sends
  `Last-Event-ID` and the server replays what was missed from MongoDB.
- Replay is cursor-paged in batches of 20, waits for the socket to drain, and stops at 1000
  events or 2 MB with a `reset` event (the client then refetches). At most 8 replays run at once
  per instance; events are compact (a 280-character preview, not the message body) and capped at
  16 KB.

**Key decision and trade-off.** SSE instead of WebSockets: one-way server-to-client is all the
board needs, it works through the HTTP proxy, and reconnect with replay is built into the
protocol. The client sends changes through the normal REST API.

**How it is tested.** 10 integration tests in Phase 3 (replay, gaps, tenant isolation, limits),
plus the memory probe below.

**Measured.** With 600 events and 5 paused reconnects, memory grew by about 8 MB after the fix;
before it, the same probe grew RSS by about 265 MB (Phase 3 review H3).

**Follow-ups.**

- _Multiple API instances?_ Each instance watches the `events` collection with one MongoDB change
  stream (`infra/mongo/event-stream.ts`) and fans out to its own clients; replay reads the same
  collection, so any instance can serve any client. If the change stream loses its place, every
  local stream is closed and clients replay with Last-Event-ID.
- _Why a reset instead of replaying everything?_ A client that has been away for a long time is
  cheaper to refetch than to replay; the cap protects memory.

### 3.5 Inbound email

**Problem.** All channels share one Gmail inbox polled over IMAP. Email is attacker-controlled
input: malformed MIME, huge headers, spoofed senders.

**What I built** (`modules/inbound/`):

- Per-message isolation in the poller (`imap-poller.ts`): a permanent failure quarantines the
  message at once, a transient one after 5 polls, and the checkpoint always advances.
  Quarantined mail (cut at 512 KB, kept 7 days, within per-workspace payload budgets so a flood
  cannot fill the 512 MB database) is kept for an admin to inspect or release.
- Sender authentication (`sender-auth.ts`): the From header proves nothing. The code reads the
  topmost `Authentication-Results` header that Gmail itself added and treats the sender as
  verified only when DMARC passes for the From domain, or DKIM/SPF pass for a domain aligned with
  it (same organisational domain via the public suffix list, `tldts`). An unverified sender can
  open a ticket but can never continue someone else's conversation.
- Address keys for channels are never reused after deletion (tombstoned), so a new tenant cannot
  claim an old address and receive another company's mail.

**Key decision and trade-off.** Polling IMAP instead of an inbound-mail provider: free, but
slower (poll interval) and it needs careful checkpointing.

**How it is tested.** 7 IMAP integration tests in Phase 3; the review's closing probe sent six
hostile messages in one poll (an empty attachment type, 5000 Cc addresses, 80-level MIME nesting,
invalid UTF-8, a 20 000-character display name, plus a legitimate mail for another tenant): 5
accepted, the nested one quarantined, the other tenant's ticket created, and the next poll fetched
nothing, so the checkpoint had advanced.

**Follow-ups.**

- _Why relaxed alignment?_ That is DMARC's default (RFC 7489): `mail.example.com` and `example.com`
  share an organisational domain.
- _What was the original bug?_ Mistake 5.3: one bad email stopped inbound mail for every tenant.

### 3.6 RAG: chunking, hybrid search, held-out evaluation

**Problem.** Drafts must answer from the company's knowledge base, with citations, without a
vector database or an ML model in the API process.

**What I built** (ADR-0011, `modules/kb/`):

- Ingestion: Markdown, HTML and PDF. PDFs are parsed in a child process with a memory watchdog
  (`ingest/pdf.ts`); Markdown is parsed and re-serialised so raw HTML and `javascript:` links
  never survive (`ingest/safe-markdown.ts`).
- Chunking (`ingest/chunker.ts`): heading-aware, 350 tokens per chunk including the heading path,
  15 % overlap inside a section, sections never share a chunk, code blocks kept whole. Unchanged
  chunks keep their vectors on re-index (content hash).
- Embeddings: bge-small-en-v1.5, 384 dimensions, the same model everywhere (Workers AI in
  production, a local ONNX model in dev and CI).
- Search (`retrieval/`): a per-workspace `Float32Array` matrix on a `SharedArrayBuffer`, exact
  dot-product top-k in a worker thread, fused with MongoDB `$text` results by weighted reciprocal
  rank fusion (k = 60, text weight 0.1) with a cosine floor of 0.70, so questions the KB cannot
  answer get no passages.

**Key decision and trade-off.** Brute-force exact search instead of an ANN index or vector DB.
At the budget of 20 000 chunks per workspace the matrix is 29.3 MiB and search is fast enough;
above it, ingestion is blocked until an Atlas `$vectorSearch` implementation is switched on.
Exact search also makes the retrieval eval deterministic in CI.

**How it is tested.** The retrieval eval (`apps/api/evals/retrieval/`) has 36 documents and a
tune/test split: parameters were chosen on the tune split only, and results are reported on the
held-out test split.

**Measured (held-out test split, 32 answerable and 16 unanswerable questions).** Hybrid
recall@1 0.891, recall@3 0.969, recall@8 1.0, MRR 0.961 (95 % CI 0.906 to 1); text-only MRR
0.851. With the 0.70 floor, 12 of 16 unanswerable questions get no passages. Sequential hybrid
search p50 63 ms, p95 190 ms on the shared laptop (nightly run under heavier load: p95 348 ms).

**Follow-ups.**

- _Why hybrid?_ Keyword search catches exact terms (error codes, product names) that embeddings
  blur; vectors catch paraphrase. On this eval text-only MRR is 0.851 against 0.961 hybrid, and
  vector-only matched hybrid, so the text weight is small.
- _Is 36 documents enough?_ No, and the docs say so: confidence intervals are reported, and
  growing the dataset is an open item.

### 3.7 AI safety

**Problem.** Customer emails and uploaded KB articles are untrusted text that goes into a prompt.
A model can be told to promise a refund, leak its prompt, or propose a tool call. Drafts can
also state things the sources do not support.

**What I built** (`modules/ai/`), in layers, so no single check is the gate:

1. **Consent and data protection.** AI is off per workspace until an admin opts in (recorded who,
   when and which consent text). Only allowed providers are ever called, including on fallback.
   PII (emails, phones, card numbers by Luhn, IBANs, and Indian PAN, GSTIN and PIN codes) is
   replaced with typed placeholders before every call and restored server-side
   (`privacy/redact.ts`). Prompts are not logged.
2. **Input defences.** Untrusted text is fenced in the prompt with a canary (`prompts/safety.ts`).
   A detector normalises look-alike letters, zero-width characters and base64, and covers several
   languages. KB passages are scanned at ingest and again at retrieval; a flagged passage is
   never offered to the model (`policy.ts#scanPassage`).
3. **Structural limits.** A tool proposal must be backed by the customer's own words
   (`corroborateTool`); priority changes need corroborating evidence; a suspected injection never
   yields tools.
4. **Output checks, per sentence** (`grounding.ts`, `entailment.ts`): a sentence is held back if
   it is factual but uncited, cited but not supported by its passage, promises a refund or
   approval its passages do not, asks for credentials, or contains a link that is not allowed.
   Policy-type claims need an admin-verified policy article. A negation check plus a small LLM
   judge flags sentences that contradict their source; contradicted sentences cannot be sent at
   all.
5. **The human gate.** Approval re-runs every check on the final text, edited or not. Any open
   issue returns 422 `DRAFT_NEEDS_REVIEW` until the agent acknowledges it; a newer customer
   message returns 409 `DRAFT_STALE`. AI text can only be sent through this endpoint.

**Key decision and trade-off.** The detector is a regex and will be bypassed; it is one signal,
not the gate. Holding back unsupported sentences means more drafts need human review (40 % of
answered drafts on the tune set, 50 % held-out). I chose more review over unflagged false
promises.

**How it is tested.** The AI eval (`apps/api/evals/ai/`) runs in CI on recorded model output
(cassettes) with network blocked: triage accuracy, citation validity and coverage, refusal
correctness, injection resistance, plus adversarial sets. Integration tests prove the approval
gate cannot be bypassed through the API.

**Measured** (`docs/PROGRESS.md`, Phase 5 quality round; small samples, about ±12 to 15 points).
Held-out: priority as applied 0.84 at full coverage, citation precision 0.684, refusal
correctness 0.889; uncited or unsupported sentences sent without review went from 87 % of drafts
to 0. Injected priorities applied: 0. Tool calls after the policy on injected input: 0. The
reviewer's 8 live attacks: 0 succeeded after the fixes (before: 3 of 5 draft probes produced
unflagged false promises, links or tool proposals).

**Follow-ups.**

- _Isn't a regex easy to bypass?_ Yes. The gates are structural: filtered passages, tool
  corroboration, per-sentence output checks and a human approval that re-checks the final text.
  A bypassed detector costs a flag, not a false refund promise.
- _Why not an LLM to detect injections?_ It is also used (the triage model returns its own
  injection verdict), but a model can be talked out of its verdict by the same attack.
- _How honest is the eval?_ The held-out split was written before tuning but by the same author,
  and the review probes were visible while hardening, so they measure the fixes, not
  generalisation. That is written down next to the numbers.

### 3.8 Outbound webhooks

**Problem.** Customers want ticket events pushed to their systems. Webhooks call arbitrary URLs
(SSRF risk), receivers are slow or down, and retries must not flood the queue.

**What I built** (ADR-0013, `modules/webhooks/`, `infra/http/safe-http-client.ts`):

- Signature: `X-Resolve-Signature: t=<unix>,v1=<HMAC-SHA256(secret, t + "." + body)>`, both
  secrets during rotation; receivers check a 5-minute tolerance and dedupe by event id.
- SSRF guard: DNS resolved once and pinned, private and reserved ranges blocked, no redirects,
  10 s timeout, 64 KB response cap.
- Delivery: one job per attempt, equal-jitter backoff up to 6 hours, 14 attempts, then dead.
  410 disables the endpoint; 20 dead deliveries in a row disable it and email the owners.
- Backlog cap: at most 2000 pending deliveries per endpoint; overflow is dead-lettered as
  `backlog_full` (redeliverable).

**Key decision and trade-off.** Equal jitter instead of full jitter: it keeps a minimum gap between
retries while still spreading retry storms.

**How it is tested.** Signature tests, one SSRF unit test per blocked range (29), DNS rebinding and
redirect tests, retry and disable tests, and the backlog cap.

**Follow-ups.**

- _Why sign the timestamp?_ It stops replay of an old captured request.
- _What was wrong at first?_ Mistake 5.6: a busy endpoint created a new job document every 1 to 5
  seconds per pending delivery.

### 3.9 Chat widget

**Problem.** A script that runs on customers' websites: it must not break their page, must not be
abused by anyone who copies the public key, and must know when a visitor is really who they claim.

**What I built** (`apps/widget/`, `modules/widget/`, `docs/widget-embed.md`):

- One script, 27.2 kB raw / 9.7 kB gzip, rendered in a closed Shadow DOM so the host page's CSS
  cannot leak in or out. It never writes HTML strings (works with Trusted Types and a strict CSP).
- Allowed origins per workspace; other sites get no widget.
- Identity verification: the customer's backend signs the visitor's email with an identity
  secret, `HMAC-SHA256(secret, email + "|" + expires)`; unsigned visitors are labelled unverified.
- Abuse controls: anonymous quotas keyed by IPv6 /64 and /48 (IPv4 /32 and /24), anonymous traffic
  limited to 60 % of each daily workspace cap, slow mode on bursts, stream caps per account, and
  AI triage only once per conversation, inside its own 20 % slice of the AI quota.

**Key decision and trade-off.** An origin check is not security (any non-browser client can forge
`Origin`), so cost-bearing work (AI) is never triggered by anonymous messages alone: an anonymous
conversation is triaged only when an agent opens it.

**How it is tested.** Widget unit tests (XSS payloads against the small Markdown renderer), widget
end-to-end tests on a separate origin (`apps/widget/demo`), and the review's abuse probes.

**Measured** (Phase 7 review closing probes). Before the fix, anonymous sessions on rotating IPv6
addresses used up a 30-call daily AI quota; after it, 4 sessions sending 40 messages caused 0
triage calls. Rotating within one /64 was cut off after 30 sessions.

**Follow-ups.**

- _Why Shadow DOM?_ Style isolation both ways, and the host page cannot easily reach into it.
- _Why a signature with expiry?_ A leaked signed email stops working after at most 24 hours.

### 3.10 Free-tier engineering

**Problem.** Render free gives 512 MB, Atlas M0 gives 512 MB of storage, Workers AI and Groq have
daily limits. Everything has to fit.

**What I built.**

- Node heap capped at 400 MB, RSS target under 480 MB, no ML model in the API (embeddings on
  Workers AI), vector matrices in an LRU capped at 64 MB.
- Per-workspace daily quotas for AI calls, embeddings (20 000 chunks a day) and mail, all reserved
  atomically in MongoDB (`QuotaStore.reserve`, a conditional `findOneAndUpdate`), refunded on
  failure.
- Mail: a platform daily budget of 400 with 100 reserved for verification and password reset;
  per-recipient caps; caps for young accounts; an operator kill switch (ADR-0018).
- Finished jobs kept 1 day; quarantined mail capped; SSE replay bounded.

**Key decision and trade-off.** Atomic reservations instead of check-then-increment (see mistake
5.2). A reservation that later fails is refunded, so refused work costs nothing.

**Measured.** Production rehearsal (`scripts/rehearse-prod.mjs`, built API with a 400 MB heap behind
the real proxy): ready in 10 to 13 s, RSS 156 MB at ready and 159 MB after the smoke test. KB load
test: RSS 137 MiB at start, 217 MiB under load, 257 MiB peak.

**Follow-ups.**

- _What breaks first at scale?_ The single instance and the in-process vector matrices. The
  `VectorIndex` and `JobQueue` interfaces exist so both can move out (Atlas vector search, a
  managed queue).
- _Cold starts?_ Render free sleeps when idle; an optional keep-warm job pings it.

### 3.11 Evals in CI

**Problem.** AI quality regresses silently when a prompt, model or retrieval parameter changes.
Live model calls in CI are slow, flaky and cost quota.

**What I built** (ADR-0014, `apps/api/evals/ci/`):

- `npm run eval:ci` runs the retrieval eval and the AI eval in replay mode, with fetch and DNS
  blocked, so CI makes no network calls.
- `evals/thresholds.json` gives each metric a direction, a tolerance against the committed
  baseline and an absolute floor or ceiling.
- Cassette integrity: a fingerprint of the prompt templates. Changing a prompt without
  re-recording fails with the steps to re-record.
- A PII lint on datasets (non-example email domains, Luhn-valid cards, checksum-valid IBANs fail).
- Nightly (non-blocking): the live AI eval when a key is present, KB performance and timing tests.

**Key decision and trade-off.** Replay instead of live calls in the blocking gate: deterministic
and free, but it only proves the pipeline around the model; model drift is caught by the nightly
live run.

**How it is tested.** The gate was proven by failing it on purpose: a seeded metric regression and
a changed prompt template both fail it (38 metrics passing on the clean run).

**Follow-ups.**

- _How big are the datasets?_ 80 triage tickets (50 tune, 30 held-out) and 97 retrieval queries.
  The plan asked for 200 and 100; that gap is an open item.
- _How do you avoid flaky gates?_ Timing-based assertions moved to the nightly job; CI asserts
  order and outcomes, not wall-clock time.

### 3.12 AI-first chat with human handover (ADR-0019)

**Problem.** Widget visitors want an answer now; most questions are already in the help centre.
But this is the one place where AI text reaches a customer with no person approving it, on a free
tier, from anonymous visitors.

**What I built.**

- Gates cheapest first, in code: explicit request for a person (English, Hinglish, Devanagari),
  sensitive topics, injection, frustration and the turn cap cost zero tokens; then budgets, then a
  retrieval floor, then one model call that may only write cited sentences and signals.
- All-or-nothing output checks: every sentence must cite an offered passage, pass the ground check
  and output policy (verified policy articles, link allowlist, no credential requests), and be
  judged `supported` by a separate entailment call. If the judge is down, the AI does not answer.
- Handover always works: reasons from a fixed enum (Zomato's lesson), sticky once a person has the
  chat, SLA starting at handover (`slaStartedAt`), an AI summary card for the agent, and AI
  messages never counting as a first response.
- Conditional writes on the chat state and the latest visitor message, so a newer message, an agent
  reply or a take-over always beats a running job; a watchdog hands over if a job dies.

**Key decision and trade-off.** Answer rate for safety: dropping one bad sentence (as drafts do)
could flip the meaning of a policy, so chat sends everything or nothing. Disclosure is UI chrome,
not model text, so a prompt injection cannot remove the AI label.

**Measured.** The chat eval (`npm run eval:chat`) checks every sent sentence on its own against
the passages it cites (stricter than the production gate), and gates zero unsupported sentences,
zero off-target answers, precision >= 0.9, answer rate >= 0.8 (a gate that passes when the AI
never answers is worthless, and a unit test proves it fails) and 100 % handover on human
requests, injections and sensitive topics. The weak spot the first run showed: true, cited answers
to a neighbouring question at similarities 0.74-0.79. The similarity floor went from 0.70 to 0.80,
chosen on the tune split by a fixed rule; held-out then had 0 off-target answers, precision 1.0
and answer rate 0.8 (one answerable question at 0.758 now goes to a person). See ADR-0019.

**Follow-ups.**

- _Why not stream tokens?_ Every sentence must pass the checks before the visitor sees anything.
- _What can still go wrong?_ True, supported sentences in a misleading combination; mitigated by
  tenant-only sources and the article links shown, recorded as a known limit.

## 4. Numbers you can quote

All from `docs/PROGRESS.md` unless noted. Say the date and conditions with them.

| What                                 | Number                                                    | Source and conditions                    |
| ------------------------------------ | --------------------------------------------------------- | ---------------------------------------- |
| Integration tests                    | 951 passed, 3 skipped (nightly-only timing tests)         | Phase 8 CI run, 01-12-2026               |
| End-to-end tests (Playwright)        | 110 passed (2 flaky, 4 timed out at load average 30)      | Phase 8 CI run, 01-12-2026               |
| Same integration suite on TiDB       | 40 files, 964 tests passed                                | Phase 9, local TiDB v8.5.1               |
| Web unit tests                       | 192                                                       | Phase 5/4/7 web round                    |
| Retrieval, held-out                  | MRR 0.961, recall@1 0.891, recall@8 1.0                   | `apps/api/evals/retrieval/baseline.json` |
| Unanswerable questions rejected      | 12 of 16 at the 0.70 floor                                | same                                     |
| Hybrid search latency                | p50 63 ms, p95 190 ms (nightly, heavier load: p95 348 ms) | `npm run perf:kb`, shared 4-core laptop  |
| Vector memory at budget              | 29.3 MiB for 20 000 chunks                                | ADR-0011                                 |
| API memory in production mode        | RSS 156 MB at ready, 159 MB after smoke (480 MB target)   | `scripts/rehearse-prod.mjs`              |
| SSE replay memory                    | +8 MB with 5 paused reconnects (was +265 MB)              | Phase 3 review H3 probe                  |
| AI: unreviewed unsupported sentences | 87 % of drafts before, 0 after (held-out)                 | Phase 5 quality round                    |
| AI: injected priority applied        | 0                                                         | same                                     |
| AI: review attacks succeeding        | 0 of 8                                                    | same                                     |
| Widget size                          | 27.2 kB raw, 9.7 kB gzip                                  | `scripts/build-pages.mjs`                |
| Architecture decisions recorded      | 18 ADRs                                                   | `docs/adr/`                              |

Do not round these into marketing numbers, and do not quote user counts or uptime: the app is not
deployed yet.

## 5. Mistakes I made and fixed

Every phase was reviewed by someone who had not built it. These are real findings from
`docs/reviews/`, with what changed. They make good answers to "tell me about a bug you are proud
of fixing" or "what would you do differently".

### 5.1 Tenant guards that were not airtight (Phase 0)

The design said "unscoped access is impossible by construction". The review showed four ways
round it: `strictQuery` silently dropping a typo'd tenant key, widening operators like `$in`, a
CTE shadowing a table name, and document `save()` matching by `_id` only. Each was closed with a
test. **Lesson:** "impossible by construction" is a claim to attack, not to trust; write the
bypass tests first.

### 5.2 Rate limits that a burst walked straight through (Phase 2)

Invite and mail quotas read the counter, then incremented it later. Many parallel requests all
saw the old count and all passed. Fixed with atomic reservations (`count < limit` inside the
`findOneAndUpdate` filter) and refunds. In the closing probe, 30 parallel sends to one address
with a cap of 3 delivered exactly 3. **Lesson:** check-then-act is a race; make the check and the
increment one operation.

A related one: a lazily computed dummy password hash cached a rejected promise when the first
unknown-email login arrived under load, which made unknown emails answer differently (an
enumeration oracle). It is now computed at boot.

### 5.3 One email stopped inbound mail for everyone (Phase 3, critical)

The IMAP checkpoint only advanced after a message was handled, and any error aborted the poll. One
malformed email, retried forever, blocked every tenant's mail. Fixed with per-message isolation,
quarantine and a checkpoint that always advances. **Lesson:** in a shared pipeline, a single
poison message must never block the queue.

### 5.4 A fairness fix that only looked at the oldest 1000 jobs (Phase 3 re-review)

Claiming grouped only the 1000 oldest due jobs. If one tenant owned all of them, no other tenant's
job, and no system job such as the IMAP poll, was visible. Fixed with a reserved system lane,
skipping saturated workspaces and a round-robin index seek. **Lesson:** a `$limit` before a
`$group` changes the meaning of the query.

### 5.5 Sanitisers and parsers that were too clever (Phase 4)

A PDF "bomb guard" only measured the first decompression stage, so nested filters slipped past;
several regexes were quadratic on long input; and a regex Markdown sanitiser disagreed with how
CommonMark parses, so raw HTML survived. Fixes: PDF parsing in a child process with a memory
watchdog, linear patterns, and a real Markdown parser whose tree is re-serialised. **Lesson:**
parse, do not pattern-match, untrusted formats; isolate parsers you do not control.

### 5.6 AI output treated too kindly (Phase 5)

KB passages were trusted, the injection detector was English-only and fooled by one Cyrillic
letter, and "uncited" was only a flag a member could approve with one click. The reviewer's draft
probes produced unflagged false promises in 3 of 5 attempts. Fixed with the layered design in
3.7. **Lesson:** retrieved content is untrusted input too, and a warning nobody has to read is
not a control.

### 5.7 Webhook retries that grew the jobs collection (Phase 6)

A busy endpoint re-enqueued a new job document every 1 to 5 seconds per pending delivery, each kept
for 7 days: storage grew with the backlog on a 512 MB database. Fixed by rescheduling the same job
(`DeferJobError`), a 2000-delivery backlog cap and 1-day retention of finished jobs. **Lesson:**
on a small database, every retry design needs a storage budget.

### 5.8 Anyone with the widget key could spend a tenant's AI quota (Phase 7)

The public key plus a forged `Origin` header let a script trigger one AI triage per message;
about 10 sessions used up a tenant's daily quota in a minute. Fixed by triaging once per
conversation, deferring anonymous triage until an agent opens the ticket, and keying anonymous
limits by network prefix. **Lesson:** never let unauthenticated input trigger billed work.

### 5.9 Process mistakes

- A commit once picked up another team's uncommitted changes in a shared file and broke the build
  at HEAD; it was fixed with a follow-up commit, and since then every commit is checked with
  `git show --stat` and history is never rewritten.
- Early "format OK" claims checked only changed files, while CI checks the whole repository (Phase
  0 re-review N7). Verification now runs the same command CI runs.

## 6. What I would do next

In priority order, all recorded as open items in PROGRESS:

1. **Deploy** (Cloudflare Pages, Render, Atlas, TiDB Cloud), finish the TiDB Cloud TLS check, run
   the smoke test and the end-to-end suite against the preview, then fill in the live link.
2. **Backups:** Atlas M0 has none; a weekly `mongodump` plus TiDB export runbook.
3. **Bigger, independent eval sets:** at least 200 triage tickets and 100 RAG questions, written
   by someone who has not seen the prompts, including multilingual and obfuscated attacks.
4. **Alerts** for budget exhaustion, AI breaker trips, quarantine caps and disabled webhooks (log
   lines today).
5. **Scale path:** Atlas vector search behind the existing `VectorIndex` interface; a managed
   queue behind `JobQueue`; a second API instance once the plan allows it.
6. **The demo endpoint** (`POST /demo/sessions`) so the landing page's flagged demo can be
   switched on.

## 7. Live demo script (5 minutes)

There is no public deployment yet, so demo from a local stack. Prepare it before the call.

**Preparation (before the interview):**

1. `npm install`, `cp .env.example .env`, set the MySQL password and a `GROQ_API_KEY`, then
   `npm run db:migrate` and `npm run dev` (API on 3000, web on 4200). Dev mail is written to
   `.data/mail-outbox.jsonl`, which is where the verification link is.
2. Sign up, verify, create a workspace. In Settings > AI, enable AI (this records consent).
3. In Knowledge, publish a public article such as "Refunds" with two sections (who can get a
   refund, how to request one).
4. In Settings > Widget, add `http://127.0.0.1:4320` as an allowed origin and copy the public key.
   Build the widget and start its host page (a different origin, like a customer site):
   `npm run build -w @resolve/widget && npm run serve:demo -w @resolve/widget`, then open
   `http://127.0.0.1:4320/?key=<key>&api=http://localhost:3000`.
5. Have a second browser window with the inbox open, and `docs/ARCHITECTURE.md` ready.

**The five minutes:**

| Time      | Show                                                                                                                                     | Say                                                                                                                  |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 0:00-0:30 | The inbox                                                                                                                                | "A multi-tenant support desk; this is one workspace. Everything here is scoped to it in the data layer."             |
| 0:30-1:30 | Send a chat message from the widget page ("How do I get a refund on my annual plan?"). The ticket appears in the inbox without a reload. | "The widget is a 9.7 kB gzip script in a Shadow DOM. The message became a ticket and an event; SSE pushed it here."  |
| 1:30-2:45 | Open the ticket: triage chips and the AI draft with `[1]` citations. Click a citation to show the passage.                               | "Triage and the draft run as background jobs. Each sentence is checked against its cited passage."                   |
| 2:45-3:45 | Edit the draft to add "We will refund you today." Approve. The API refuses with the issue listed.                                        | "Approval re-runs the checks on the final text. An unsupported promise needs an explicit, recorded acknowledgement." |
| 3:45-4:30 | Send a human-acknowledged version; show the reply arriving in the widget.                                                                | "A human always sends; the AI never does."                                                                           |
| 4:30-5:00 | Settings > AI (consent record, quota) or the architecture diagram.                                                                       | "Free-tier constraints: no Redis, no vector DB, 512 MB. Here is how the pieces fit."                                 |

**AI-first chat variant (ADR-0019).** In Settings > Chat widget, turn on "Let the AI assistant
answer first" (needs AI enabled and the article marked verified in Settings > AI). Ask the refund
question in the widget: the AI answers with the AI chip and an article button; click "Yes, thanks"
and show the chat under the inbox's "AI conversations" filter as resolved by AI. Then type "agent se
baat karni hai": it hands over without a model call, the inbox shows an "AI handover" snackbar and
the summary card, and the agent's reply appears in the widget without an AI chip.

**If something fails live:** AI unavailable shows manual mode (that is a feature: AI never blocks
ticket intake; say so). If the widget fails, create a ticket from New ticket in the inbox. Keep the
screenshots in `docs/screenshots/` and the e2e visual baselines in
`e2e/tests/visual.spec.ts-snapshots/` as a fallback.

## 8. How the project was built

Say this plainly if asked; it is a strength when told accurately.

- **A written plan with gates.** [PLAN.md](PLAN.md) splits the work into ten phases (0 foundation
  to 9 hardening and deploy prep), each with an owner, dependencies and a definition of done:
  lint, typecheck, tests, build and e2e green; every tenant-owned query has a cross-tenant
  negative test; no stubs or fake success paths; docs updated.
- **Built with AI coding agents.** Most of the code was written by AI coding agents (Claude Code)
  working as owner teams per phase, with me directing the work, choosing between options at
  decision points and approving what was merged. Be accurate about your own role and adjust this
  line to what you actually did; do not claim you hand-wrote code you did not.
- **Independent reviews as gates.** A phase closed only after a reviewer who had not built it
  probed it, often with live attacks (`docs/reviews/`). Findings were fixed, then re-reviewed and
  given a final check. Most of section 5 comes from those reviews.
- **Decisions written down.** 18 ADRs in `docs/adr/` record each decision, its context and its
  consequences, and were amended when a review changed them.
- **Honest measurement.** Numbers are recorded with the machine load and caveats (small samples,
  who wrote the held-out set). [PROGRESS.md](PROGRESS.md) is append-only: it shows what was
  claimed, what the review found, and what changed.

What I can show I understand, which is what interviewers test: why each decision was made, what
it costs, how it fails, and how it is tested. Use sections 3 and 5 for that.
