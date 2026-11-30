# Learning notes

What each phase built and why, written to be read before touching the code or before an
interview about it. Newest phase last.

## Phase 2: What & why (web auth, sessions and workspaces)

### The login and refresh flow, end to end

1. **Sign in** (`apps/web/src/app/features/auth/login.page.ts`). The form posts to
   `POST /api/v1/auth/login` through `AuthApi.login` (`core/identity/auth-api.ts`). The API
   answers with `{ accessToken, expiresIn, user }` and sets two cookies:
   - `__Secure-rs_rt`: the opaque refresh token. httpOnly, Secure, SameSite=Strict,
     `Path=/api/v1/auth`, so JavaScript can never read it and the browser only sends it to the
     auth routes.
   - `__Host-rs_csrf`: a readable CSRF value bound to the refresh family (ADR-0006).
2. **Access token in memory only** (`core/auth/session-tokens.ts`). `AuthService.startSession`
   stores the JWT in `SessionTokens`, a plain field, not localStorage or sessionStorage. An XSS
   payload cannot steal it from disk, and it dies with the tab. `AuthService.loadMe` then calls
   `GET /auth/me` for the user, their workspaces and `lastWorkspaceId`.
3. **Every API call** goes through `core/auth/auth.interceptor.ts`:
   - public routes (login, signup, verify, forgot/reset, invite preview/accept-new) are sent
     as-is, and their 401 means "wrong password", not "expired session";
   - `/auth/refresh` and `/auth/logout` get `X-CSRF-Token` copied from the readable cookie
     (double submit) and never a bearer token;
   - everything else waits for any refresh in flight, then gets `Authorization: Bearer <token>`.
4. **Silent refresh on 401**. When a bearer request fails with 401 the interceptor calls
   `SessionTokens.refresh()`. That method is **single-flight**: the first caller starts
   `POST /auth/refresh` and every concurrent caller awaits the same promise, so five parallel
   401s rotate the refresh token once, not five times (five rotations would look like token
   reuse to the server and revoke the whole family). Each failed request is retried once with
   the new token. A request that sent an older token while another request already refreshed
   just retries with the current token, without a second refresh.
5. **Proactive refresh**. `AuthService.applyToken` schedules a refresh one minute before the
   15-minute access token expires (only while the tab is visible), so most requests never see
   a 401 at all.
6. **Reload restores the session** (`AuthService.ensureRestored`, called by the route guards).
   With no CSRF cookie there is no refresh family in this browser, so the app goes straight
   to "signed out" without a network call. Otherwise it refreshes, then loads `/auth/me`.
7. **When the refresh fails** (revoked, reused, expired, CSRF mismatch) `SessionTokens` calls
   the registered `onLost` handler: `AuthService.sessionLost` clears all state and routes to
   `/auth/login?reason=expired&returnUrl=...`.
8. **Sign out** posts `/auth/logout` (cookie route, CSRF header), clears memory and tells other
   tabs over a `BroadcastChannel('rs-auth')` so they sign out too. "Sign out everywhere" calls
   the bearer route `/auth/logout-all` first.

Guards (`core/identity/guards.ts`) sit on the routes: `authGuard` on the shell (and sends people
without any workspace to `/workspaces/new`), `guestGuard` on sign-in/sign-up, `permissionGuard`
reading `data.permission` against `ROLE_PERMISSIONS` from `packages/shared`, and
`verifiedEmailGuard` on invitations. `core/auth/lazy-guard.ts` loads them on first use, so the
route table in the initial bundle stays free of zod and HTTP code.

### Email-link tokens

Verification, reset and invite links carry the token in the URL **fragment**
(`/auth/verify-email#token=...`). Browsers never send fragments to servers or in `Referer`
headers, so tokens cannot leak into access logs. `features/auth/fragment-token.ts` reads the
token and immediately replaces the URL without it, so it is not left in history. While an
invitee signs in, `PendingInvite` keeps the token in memory, never in a query string or storage.

### Key decisions

- **Contracts drive the client.** `core/identity/endpoints.ts` builds every URL from
  `CONTRACTS` in `packages/shared`, and every response is parsed with the shared zod schema in
  `ApiClient`. A backend path or shape change breaks the build or a parse, not production.
- **Errors carry a reason.** `core/api/app-error.ts` maps `code` and the optional `reason`
  (`INVALID_CREDENTIALS`, `LAST_OWNER`, `SLUG_TAKEN`, ...) to precise copy, reads `Retry-After`
  for rate limits, and `ui/forms/server-errors.ts` puts validation `details` on the right form
  fields. The map is `Partial` on purpose: reasons added by later phases fall back to the code
  message instead of breaking the build.
- **The UI mirrors RBAC, the API enforces it.** Members, invitations and the settings nav use
  `canChangeRole`, `canRemoveMember` and `canAssignRole` from `packages/shared` to show only
  allowed controls. Server errors are still handled, because the UI can be stale.
- **Optimistic UI only where it is safe.** Role changes, removals and revocations update the
  list only after the API confirms; on failure the list reloads. Nothing security-relevant
  pretends to succeed.
- **Bundle budget.** Auth state, guards and zod live in lazy chunks. The initial bundle keeps
  only the interceptor and the token holder (370 kB raw, warning at 400 kB).
- **E2E against the real stack.** Playwright starts its own API (port 3210, migrations first,
  MySQL `resolve_test_web`, a private Mongo on 27218) and web dev server (4210), with an outbox
  file for mail. Each test sends its own
  `X-Forwarded-For` (`TRUST_PROXY=true` in the e2e API only), so per-IP auth limits do not
  couple unrelated tests.

### Interview questions

1. **Why keep the access token in memory instead of localStorage?** localStorage is readable by
   any script on the origin, so one XSS bug leaks a token that works until it expires. In memory
   the token disappears with the tab and lives at most 15 minutes. The long-lived credential is
   the refresh token, and it sits in an httpOnly cookie JavaScript cannot read.
2. **The refresh cookie is SameSite=Strict. Why also a CSRF token?** Defence in depth.
   SameSite depends on the browser getting the site boundary right (and same-site subdomains
   are still "same site"). The server also checks the `Origin` allowlist and requires
   `X-CSRF-Token` to equal the readable cookie, and that value is an HMAC of the refresh family,
   so an attacker who cannot read our cookies cannot forge it.
3. **What goes wrong without a single-flight refresh?** Each concurrent 401 would rotate the
   refresh token. The second rotation presents a token that was just replaced, which the server
   treats as reuse (a stolen token) and revokes the whole family, signing the user out. Sharing
   one promise turns N failures into one rotation and N retries.
4. **How do you stop a retry loop?** The interceptor retries each request at most once, and the
   retry is outside the `catchError` that triggered it. If the refresh itself fails, the token
   holder reports the session as lost and the original 401 propagates. Public routes never
   trigger a refresh, so a wrong password cannot start one.
5. **Why put email-link tokens in the fragment?** The fragment is never sent to the server or in
   `Referer`, so proxies, CDNs and access logs never see it. The page reads it, strips it from
   the address bar, and posts it once in a request body.

### After the review: when is a session really over?

The first version treated every failed refresh as "signed out". The review showed why that is
wrong in production: a cold-starting server answers 503, a phone loses signal, a proxy restarts.
`classifyRefreshError` (`core/identity/auth.service.ts`) now separates two cases:

- **The server ended it**: 401/403 (and 400 for malformed cookies), for example
  `SESSION_REVOKED`, `CSRF_FAILED`, `ORIGIN_NOT_ALLOWED`. Clear state and go to sign-in.
- **The server could not answer**: network errors, 5xx, 429. Keep the token and the session,
  fail the waiting request with the real error, and let `SessionTokens` retry in the background
  with exponential backoff and jitter, honouring `Retry-After`. The shell shows "Reconnecting";
  on a reload the app waits on a reconnect screen instead of redirecting.

Two related rules: a sign-out that cannot reach the server leaves a `rs.logoutPending` flag, so
the next load finishes the sign-out instead of silently restoring the session (shared computers);
and a 403 reloads `/me`, so role hints and route guards catch up with a role change made elsewhere.

6. **Why not sign out on any refresh failure?** Because a failed refresh is not proof the session
   ended. Signing out on a 503 or a dropped connection throws away the user's work for a problem
   that fixes itself in seconds. Only an explicit answer from the server ends a session; anything
   else is retried.

## Phase 4: What & why (knowledge base and retrieval)

### How RAG works here, end to end

1. **An admin adds knowledge.** Articles are written as markdown (`POST /kb/documents`) or
   uploaded as `.md`, `.txt`, `.html` or `.pdf` (`POST /kb/documents/upload`, multipart, 2 MiB).
   `modules/kb/upload.ts` streams the multipart body with busboy only after authentication and
   authorisation, refuses compressed bodies and stops at 2 MiB (413).
   `modules/kb/ingest/extract.ts` decides the type from the extension, then requires the
   declared type and the bytes to agree (PDFs start with `%PDF-`, text must be valid UTF-8 with
   no NUL byte and no zip/gzip/PE signature). PDFs are parsed one at a time in a sandboxed
   child process (`ingest/pdf.ts`: no secrets in its environment, heap cap, RSS watchdog,
   deadline) after a pre-scan that only accepts a single direct Flate (or image) filter and
   inflates every stream against a shared 64 MiB budget.
2. **Everything becomes safe markdown** (`ingest/safe-markdown.ts`): the text is parsed as
   CommonMark (micromark/mdast) in a worker thread with a deadline, raw HTML nodes are dropped,
   link URLs pass a scheme allowlist after entity decoding, and the tree is serialised back to
   markdown; a sanitised HTML render (`bodyHtml`) is stored next to it. Degenerate markup is
   refused by a linear pre-check before parsing. HTML uploads are first converted to text with
   `#` headings (`ingest/normalise.ts`), so chunking stays heading-aware.
3. **The write is an outbox transaction** (`service.ts` -> `KbRepository.transaction`): the
   document, its version row and a `kb.ingest` job commit together in one Mongo transaction.
   A crash can never leave a document that is never indexed, or a job for a rolled-back write.
4. **The job runs in the workspace's tenant scope** (`infra/jobs/runner.ts`): the runner claims
   with a lease, heartbeats, and runs the handler inside `runInTenant`, where the Mongoose
   guard rejects any query not scoped to that workspace.
5. **Chunk** (`ingest/chunker.ts`): split on headings first (a chunk never spans two sections),
   then pack paragraphs up to 350 estimated tokens including the context line
   `Title > Heading > Subheading`, with ~15 % overlap of whole sentences inside a section.
   Every chunk keeps its heading path and a GitHub-style anchor for citations, and a SHA-256 of
   what is embedded.
6. **Embed** (`embeddings/`): production calls Cloudflare Workers AI
   (`@cf/baai/bge-small-en-v1.5`, CLS pooling) over HTTPS; dev/test runs the same model locally
   with transformers.js in a worker thread (int8 ONNX, pinned Hugging Face revision, files
   verified by SHA-256 and cached in `~/.cache/resolve/models`). Every vector passes
   `guardVectors` (exactly 384 finite numbers, then L2-normalised) and is stored as float32
   bytes with the model id. Unchanged chunks reuse their stored vector by hash, so editing one
   paragraph re-embeds one chunk.
7. **Flip** (`ingest/pipeline.ts`): the new version's chunks are upserted next to the live ones;
   only after `assertLease()` (fencing) does one conditional update set
   `index.indexedVersion = version` while the document is still at that version, and bump the
   workspace's `kb_state.generation` in the same transaction. Then old chunks are deleted. An
   edit or delete during indexing makes the flip fail and the job cleans up its own chunks.
8. **Search** (`retrieval/search.ts`): the query is embedded and, in parallel, Mongo `$text`
   runs over the same workspace's chunks. The vector side scans the workspace matrix
   (`retrieval/vector-index.ts`): one `Float32Array` on a `SharedArrayBuffer` per workspace,
   handed zero-copy to a worker thread that computes dot products and keeps the top 50. The two
   ranked lists are merged with weighted reciprocal rank fusion, passages below cosine 0.60 are
   dropped, the best passage per document is kept and the top k become citations
   (`documentId`, `chunkId`, title, plain-text snippet, anchor, heading path, scores).
9. **Phase 5 entry point**: `KbSearchService.retrieveForTicket(workspaceId, ticket)` strips
   quoted history and signatures and masks emails, phones, cards, IBANs and postcodes
   (`infra/privacy/pii.ts`) before anything is embedded; only published documents are
   searched and the widget audience only sees public ones.

### Key decisions and trade-offs

- **Brute force, not an ANN index.** A support KB is small (budget: 20 000 chunks per
  workspace = 29.3 MiB of vectors). Exact search gives perfect recall and needs no second store
  to keep consistent with Mongo. Above the budget, ingestion is blocked with a clear error
  until the Atlas `$vectorSearch` implementation is switched on.
- **Incremental cache refresh.** A cheap `generation` read per search says whether anything
  changed; only documents whose indexed version moved are re-read. Publishing or moving a
  document only bumps the generation (metadata), no vectors are reloaded.
- **Weighted RRF (text weight 0.1, provisional).** RRF fuses by rank, so cosine and BM25-like
  scores never need calibrating. Chosen on the eval's tune split. On the held-out split hybrid
  and vector-only have the same MRR; hybrid is kept because it is never worse, lifts R@3 and
  passage hits slightly, and is what search falls back to when the embedding provider is down.
- **No bge query instruction.** The optional "Represent this sentence for searching relevant
  passages:" prefix measured worse on our KB, so queries are embedded as written.
- **Cosine floor 0.70 (provisional).** Chosen on the tune split (best balance of answerable
  recall and unanswerable rejection); on the held-out split it keeps recall@8 at 0.938 and
  rejects 12 of 16 unanswerable questions (5 of 8 hard negatives). Phase 5 also checks
  grounding, so a wrong low-confidence passage is not the last line of defence.
- **Drafts are invisible to agents and viewers** (list, get, search, chunks). Agents read
  published knowledge; owners and admins manage it (`kb.write`).
- **Optimistic concurrency.** Edits carry `version`; the update is conditional on it, so two
  simultaneous edits give one 200 and one 409 `VERSION_CONFLICT`, never a lost update.
- **Workers AI not configured is not a boot failure.** Production without Cloudflare
  credentials starts; documents fail to index with "not configured" and search degrades to
  text-only (`degraded: true`). Production with the local model is a boot failure (512 MB).

### Measured numbers (30-11-2026, after the review fixes; shared laptop, load average 8-40 on 4 cores)

| Measurement                                                                                                                           | Result                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retrieval eval, held-out test split (`npm run eval:retrieval -w @resolve/api`; 36 docs, 32 answerable + 16 unanswerable test queries) | hybrid R@1 0.891, R@3 0.969, R@8 1.0, MRR 0.961 (95 % CI 0.906-1), passage hit@1 0.656, @3 0.719; vector only MRR 0.961, R@3 0.953; text only MRR 0.851                                       |
| Floor 0.70 on the test split                                                                                                          | answerable recall@8 0.938; 12/16 unanswerable rejected (5/8 hard negatives)                                                                                                                   |
| Vector matrix at 20 000 chunks                                                                                                        | 29.3 MiB (31.6 MiB accounted with ids)                                                                                                                                                        |
| 1 000-document fixture (`npm run perf:kb -w @resolve/api`)                                                                            | sequential hybrid p50 63 ms, p95 190 ms (`$text` p95 188 ms is the bottleneck); 8 clients: 18 searches/s, p95 605 ms                                                                          |
| Memory (heap cap 400 MB)                                                                                                              | RSS 137 MiB at start, 217 MiB under search load, 257 MiB peak while churning 3 full workspaces through a 40 MiB cache (593 MiB before evicted buffers were reused): inside the 480 MiB target |
| Adversarial input (500 000 chars)                                                                                                     | linear: normaliseText <= 7 ms, htmlToMarkdown <= 57 ms; degenerate markup refused before parsing; event-loop max lag 31 ms while the sanitiser worker runs                                    |

### Interview questions

1. **How do you make sure one tenant can never retrieve another tenant's documents?**
   Three independent layers: the route resolves the workspace from a verified membership
   (`resolveTenant`), every KB query goes through `KbRepository` methods that take the workspace
   from that context, and the global Mongoose guard throws on any query whose filter does not
   carry `workspaceId === scope`. The vector cache is keyed by workspace and its loader runs in
   the tenant scope, and `KbSearchService.run` refuses to run in another workspace's scope.
   `kb-isolation.test.ts` searches B for A's secret phrase in all three modes, with A's
   collection id as a filter, with B's all-scope API key, and checks B's matrix never holds A's
   chunk ids.
2. **Why brute force instead of HNSW, and when would you change it?** Exactness, zero extra
   infrastructure, and the numbers: 20 000 x 384 float32 is 29 MiB and one scan is tens of
   milliseconds in a worker. Change when a workspace needs more than the budget or latency
   misses the target; the `VectorIndex` seam allows Atlas `$vectorSearch` (pre-filtered by
   `workspaceId`, which the tenancy guard already accepts as a first stage).
3. **What happens if two people edit the same article at once, or an edit lands while it is
   being indexed?** The edit is a conditional update on `version`, so one wins and the other
   gets 409. Indexing is keyed by (document, version): the flip only succeeds while the document
   is still at that version, so a superseded job deletes its own chunks and the newer job
   publishes. The lease is re-checked before the flip so a worker that lost its job cannot
   publish stale results.
4. **How did you choose the chunk size, fusion weights and the similarity floor?** 350 tokens
   keeps every chunk well inside bge's 512-token window (checked against the real tokenizer in
   `kb-chunker.test.ts`) while still holding a full answer; overlap 15 % covers answers that
   straddle a boundary. Fusion weight and floor were chosen on the tune half of the labelled
   eval only and reported on the held-out half with confidence intervals (MRR 0.961, 95 % CI
   0.906 to 1); with ~32 test queries they are provisional until the Phase 8 eval grows.
5. **What if the embedding provider is down?** Provider calls have timeouts, a client-side rate
   pacer and a circuit breaker (5 consecutive failures or > 50 % of the last 20; a 429 opens it
   for `Retry-After`). Ingestion jobs retry with backoff and end `failed` with a readable error
   (re-index replays them); search falls back to text-only and says `degraded: true`.

## Phase 3 backend: What & why (tickets, email in/out, realtime)

### What was built

Tickets, messages and customers in MongoDB; SLA policies and email channels in MySQL; a
transactional outbox that turns every change into a numbered realtime event; inbound email from a
shared Gmail inbox (IMAP) and from paid providers (Postmark, SendGrid, Mailgun webhooks); outbound
replies through a durable job queue; and a Server-Sent Events stream per workspace.

### Ticket lifecycle

1. A ticket is born from inbound mail (`modules/inbound/pipeline.ts` -> `TicketsService.ingestInbound`)
   or the API (`POST /workspaces/:id/tickets`, `modules/tickets/service.ts#create`). It gets a
   per-workspace number from the `counters` document `<ws>:tickets`, status `open`, priority
   `normal` (inbound) and SLA deadlines from the priority's policy (`modules/tickets/sla-timers.ts`).
2. Agents reply (`#reply`: message `out`, delivery `queued`, status `pending`, first response
   recorded), add internal notes, assign (assignee must be agent+), change status/priority/tags,
   merge duplicates (messages move, sources close with `mergedIntoId`) or act in bulk.
3. A customer reply threads back (In-Reply-To/References, else the Reply-To token) and reopens a
   `pending` or `resolved` ticket; a `closed` ticket gets a new one.
4. `sla.check` jobs fire at each deadline and record a breach only if the deadline still applies.

Every mutation runs in `runOutboxTransaction` (`infra/mongo/outbox.ts`): domain writes, then the
events (one contiguous `seq` block from `<ws>:events`), then jobs (`mail.send`, `sla.check`,
`audit.record`), then commit. Nothing is emitted for a rolled-back change, nothing is lost for a
committed one.

### Email in

- IMAP (`modules/inbound/imap-poller.ts`, `infra/mail/imap-client.ts`): a recurring `imap.poll` job
  opens the inbox read-only, lists UIDs after the checkpoint (UIDVALIDITY + last UID), fetches each
  source, parses it with postal-mime (`modules/inbound/email.ts`), finds the plus-address
  (`inbox+<addressKey>[.<replyToken>]@gmail.com`, `modules/inbound/filters.ts`), enters that
  channel's tenant scope (`channels/system-repository.ts` -> `resolveThenEnterTenant`) and hands
  it to the pipeline. The checkpoint advances per message, so a dropped connection resumes exactly.
- Webhooks (`modules/inbound/webhooks/router.ts`): the route key in the URL is hashed and looked up
  before the body is read; basic auth (Postmark, optional SendGrid) is checked in constant time;
  only then is the body read (10 MB cap) and parsed (`parsers.ts`); Mailgun additionally needs a
  valid HMAC, a timestamp within 5 minutes and an unseen token.
- The pipeline drops bounces, auto-replies and loops (still writing a receipt), sanitises HTML with
  an allowlist, and persists receipt + customer + message + ticket + events in one transaction.
  The unique receipt (workspace, Message-ID) makes redelivery a no-op.

### Email out

`mail.send` (`modules/tickets/jobs.ts`) builds the message with `Message-ID`, `In-Reply-To`,
`References` and a plus-addressed `Reply-To`, and sends it through the mailer (Gmail SMTP, optional
Brevo fallback, behind the Phase 2 send budget). Failures retry with exponential backoff and equal
jitter; after the last attempt the reply is marked `failed` (dead letter) and can be re-queued.

### Realtime

`GET /workspaces/:id/events` (`modules/realtime/router.ts`) registers the client with the hub
(`hub.ts`) in "replaying" mode, reads the head seq, replays `seq > Last-Event-ID` from `events`,
sends `ready`, then flushes the live events buffered meanwhile (deduplicated by seq). Live events
come from ONE change stream per instance (`infra/mongo/event-stream.ts`). Each event is filtered by
the subscriber's current role (`SSE_EVENT_PERMISSIONS`). Membership or session revocation arrives
through the Phase 2 system-event bus and closes streams on every instance.

### Decisions and trade-offs

- Outbox with in-transaction seq: commit order equals seq order, so replay never skips a late
  commit. Cost: writes in one workspace serialise; mitigated by queueing them per process.
- SSE over WebSockets: plain HTTP through the Cloudflare Pages proxy, header auth, built-in resume.
- Audit via a relay job instead of the same transaction: MySQL and Mongo cannot share one; the
  outbox makes the audit row certain and idempotent, at the price of a few seconds' delay.
- At-least-once mail: a crash between SMTP hand-off and the status update resends with the same
  Message-ID (mailboxes collapse duplicates) rather than risking a lost reply.
- Attachments are metadata only until an object store is chosen (Render's disk is ephemeral).

### Interview Q&As

1. **How do you guarantee a reconnecting client misses nothing?** Events get a per-workspace seq
   allocated inside the same transaction as the change (`infra/mongo/outbox.ts`), so commit order is
   seq order. The client resends `Last-Event-ID`; the server replays `seq > id` from `events`, and
   live events that arrived during replay are buffered and deduplicated by seq (`realtime/hub.ts`).
2. **What happens if the same email arrives twice?** The transaction inserts a receipt keyed by
   (workspace, Message-ID) first; a duplicate key aborts it and the API answers `duplicate`
   (`TicketsService.ingestInbound`). Messages also have a unique Message-ID index.
3. **How do you authenticate a webhook without parsing an untrusted body?** The secret is in the
   URL (`/inbound/email/:provider/:routeKey`); its SHA-256 finds the channel before the body is
   read, plus constant-time basic auth. Only Mailgun needs the body (HMAC over timestamp + token),
   with a 5-minute window and a token replay cache.
4. **Why a Mongo job queue and how is it safe across instances?** No Redis on the free plan. Jobs are
   claimed with `findOneAndUpdate` setting a lease; completion is fenced on (worker, lease token);
   failures back off with equal jitter and end in `dead`; a recurring poll uses one idempotency key
   per time slot so exactly one instance polls (`infra/jobs/queue.ts`, `tickets/compose.ts`).
5. **How do SLA timers work without a cron?** Each deadline is a job with `runAt` = deadline and a
   key including the deadline; when it fires it checks the ticket still has that deadline unmet, so
   a priority change or a reply simply makes old jobs no-ops (`tickets/sla-timers.ts`).
