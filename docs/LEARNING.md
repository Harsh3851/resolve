# Learning notes

What each phase built and why, written to be read before touching the code or before an
interview about it. Sections run in phase order (0 to 9). For the interview-ready summary, start
with [INTERVIEW-GUIDE.md](INTERVIEW-GUIDE.md); this file is the long form.

## Contents

- [Phases 0 and 1: foundation and design system](#phases-0-and-1-foundation-and-design-system)
- [Phase 2: web auth, sessions and workspaces](#phase-2-what--why-web-auth-sessions-and-workspaces)
- [Phase 3 backend: tickets, email in/out, realtime](#phase-3-backend-what--why-tickets-email-inout-realtime)
- [Phase 3 web: inbox, ticket view, realtime, channels, SLA](#phase-3-web-what--why-inbox-ticket-view-realtime-channels-sla)
- [Phase 4: knowledge base and retrieval](#phase-4-what--why-knowledge-base-and-retrieval)
- [Phase 5: AI triage, cited drafts, tools with approval](#phase-5-what--why-ai-triage-cited-drafts-tools-with-approval)
- [Phase 5 web: the AI assistant](#phase-5-web-what--why-the-ai-assistant)
- [Phase 6: outbound webhooks, analytics, CSAT](#phase-6-what--why-outbound-webhooks-analytics-csat)
- [Phase 7: embeddable chat widget](#phase-7-what--why-embeddable-chat-widget)
- [Phase 4 and Phase 7 web: knowledge UI, chat widget settings](#phase-4-and-phase-7-web-what--why-knowledge-ui-chat-widget-settings)
- [Phase 8: evals and every test suite in CI](#phase-8-what--why-evals-and-every-test-suite-in-ci)
- [Phase 9: deployment prep](#phase-9-what--why-deployment-prep)

## Phases 0 and 1: foundation and design system

These phases have no long-form notes of their own; the decisions are recorded where they were
made. Read them in this order:

- **Monorepo and contracts:** [ADR-0001](adr/0001-monorepo-npm-workspaces.md) (npm workspaces,
  zod schemas in `packages/shared` used by both the API and the web app).
- **Two databases:** [ADR-0002](adr/0002-polyglot-persistence.md),
  [ADR-0003](adr/0003-kysely-for-mysql.md), [ADR-0004](adr/0004-mongo-replica-set-everywhere.md):
  relational identity and ticket metadata in MySQL (TiDB in production), documents, events and
  jobs in MongoDB, a replica set even locally so transactions behave the same everywhere.
- **Tenancy by construction:** [ADR-0007](adr/0007-tenancy-enforcement.md). The tenant comes from
  `AsyncLocalStorage` (`infra/tenancy/context.ts`), a Kysely plugin (`infra/mysql/tenant-guard.ts`)
  and a Mongoose plugin (`infra/mongo/tenancy-plugin.ts`) refuse unscoped queries, and
  `runAsSystem` is lint-restricted and audited. The Phase 0 review section in
  [reviews/phase-0.md](reviews/phase-0.md) shows the bypasses that were found (a CTE shadowing a
  table name, document `save()` by `_id` only, `strictQuery` silently dropping a typo'd tenant key)
  and how each was closed.
- **Auth tokens and CSRF:** [ADR-0006](adr/0006-auth-tokens-and-csrf.md) (explained end to end in
  Phase 2 below).
- **Design system and shell (Phase 1):** [DESIGN.md](DESIGN.md) and the screenshots in
  `docs/screenshots/phase-1`; the review in [reviews/phase-1.md](reviews/phase-1.md) covers the
  dark-theme first paint and the always-on single-key shortcuts (WCAG 2.1.4) that were fixed.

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
  Message-ID (Gmail shows one message; other mailboxes may show a rare duplicate) rather than
  risking a lost reply.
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

## Phase 3 web: What & why (inbox, ticket view, realtime, channels, SLA)

### What was built

- **Inbox** (`features/inbox`): a list and a board view of tickets.
  - Filters: status, priority, assignee, tag, channel and SLA state.
  - Search (subject, customer or `#number`), sorting, and cursor pagination ("Load more").
  - Built-in views plus your own saved views.
  - Multi-select bulk actions.
  - Single-key shortcuts: `j`/`k` move, `x` selects, `e` resolves, `a` assigns to me.
- **Ticket view** (`features/tickets`):
  - The thread, where inbound mail, replies and internal notes look different.
  - A composer for replies and notes. A reply also sets the next status.
  - Delivery state on each reply (Queued, Sent, or Not delivered with a retry).
  - A properties panel: status, priority, assignee and tags.
  - SLA countdowns, the customer with their other tickets, and merge.
- **New ticket** page, for requests that arrive by phone or another chat tool.
- **Settings**:
  - Email channels: shared inbox or Postmark/SendGrid/Mailgun webhooks, with setup steps. Secrets are shown once and can be rotated.
  - SLA policies: create, change and remove targets per priority. Everyone can read them; only admins and owners can change them.
- **Resend verification**: the 503 reason `EMAIL_DELIVERY_FAILED` now shows a plain "could not send right now" message and pauses the button. It never retries automatically.

### How the live inbox works, end to end

1. **URL to list.** The URL query is the filter. `filterFromParams` validates it, because links are user input, and `filterToQuery` maps it onto `listTickets`. Back and forward, shared links and saved views all go through this one path.
2. **One stream per workspace.** `WorkspaceEvents` opens one fetch-based SSE stream per workspace, authenticated with a bearer header (`core/realtime/sse-client.ts`). The inbox and ticket pages share it.
   - The stream stays open for 15 s after the last page leaves, so moving between the inbox and a ticket does not reconnect.
   - Every frame is checked with the shared zod schemas (`sseEventEnvelopeSchema`, `SSE_EVENT_DATA`); malformed frames are dropped.
3. **Merging events into the list.** `upsertTicket` (`data/live-list.ts`) applies each server version of a ticket:
   - The newer `updatedAt` wins, so replays and late responses lose.
   - A ticket that no longer matches the filter is removed (resolving one drops it from "Open").
   - A new ticket is inserted only where it sorts within the loaded rows; anything later arrives with the next page.
4. **Optimistic updates.** Changes are layered over server truth with `PatchSet`:
   - A change shows at once.
   - When its request succeeds it stays until a newer server version arrives, so the row never flickers back to the old value.
   - A failed request drops it and shows a toast.
   - If no event arrives within 8 s (stream down), the page refetches.
5. **Reconnect.** The SSE client sends `Last-Event-ID` and the server replays what was missed. `event: reset` (also sent when one reconnect would replay too much), or a manual "Reconnect" after the stream stopped, makes pages refetch instead.
   - When the browser reports offline or online, the stream reconnects at once (`SseConnection.reconnect()`).
   - Without this, a dead TCP connection would only be noticed by the idle watchdog, about a minute later. The e2e test proved it: Chromium's offline mode left the old stream "live".
6. **Compact message events** (Phase 3 review H3). `message.created` carries only ids and a preview, never the body. The ticket page refetches the thread when an unknown message id arrives, coalescing bursts into one fetch. Its own replies come back in the POST response, so they cost nothing extra.

### Key decisions

- **Filters live in the URL; saved views live in the browser** (`rs.inbox.views.<workspace>`). There is no saved-views API yet, so views do not follow you to another device. A backend need is noted in PROGRESS.
- **Mail HTML has three layers of defence:**
  - the API's allowlist sanitiser;
  - Angular's `DomSanitizer` (the only HTML path that works under the Trusted Types CSP; `DOMParser` is a blocked sink);
  - `blockRemoteImages` and `hardenLinks` (`data/message-html.ts`).

  Angular's sanitizer lives in the single `@angular/core` bundle, so using it adds about 12 kB to the initial chunk. The initial chunk went from 375 to 387 kB raw, still under the 400 kB warning. This is the one Phase 3 cost outside lazy chunks, and it was accepted on purpose.

- **Board without drag and drop.** Status changes keep one accessible path each: the status select, the bulk menu, or `e`. A board you can only use with a mouse would be a second, worse path.
- **Shortcuts respect the single-key toggle** (WCAG 2.1.4). They are ignored while typing, in menus and in dialogs. Rows use a roving tabindex, so `j`/`k` move real focus and Enter opens the ticket.
- **The composer keeps the draft on any failure** and says why. Delivery problems after the API accepted a reply show on the message itself, with a retry button.
- **Sender trust is visible.** Tickets opened by mail that failed SPF/DKIM/DMARC get a warning callout and an "Unverified sender" badge on the row and on the message.
- **Replies need a confirmed email** (review H2: they leave through the platform's address). An unconfirmed agent sees why and can still add internal notes.
- **Role-based UI follows the RBAC matrix.**
  - Viewers get read-only text instead of controls.
  - Agents work tickets but cannot see channel setup.
  - SLA targets are readable by every role and editable only by roles with `sla.manage`.

### Interview questions

1. **How do you stop an old event from overwriting newer data?** Every ticket carries `updatedAt`. `isNewer` accepts a server version only if it is not older than what is on screen, and both events and responses go through the same `upsertTicket`.
2. **How do optimistic updates avoid flicker?** A successful change is "settled" but stays layered until a server version newer than the one it was made against arrives (`PatchSet.observe`). Dropping it at once would briefly show the old value until the event lands.
3. **Why not render inbound HTML with `DOMParser` and your own sanitiser?** The CSP requires Trusted Types, and only Angular's policy may create HTML. Angular's sanitizer re-serialises its output with encoded attributes, which makes the image-blocking regex exact. Remote images are blocked for privacy (tracking pixels) and because of `img-src`.
4. **What happens to a ticket that changes while it is outside your loaded page?** It is not inserted if it sorts after the last loaded row while more pages exist. Pagination brings it in, and `appendPage` deduplicates by id.
5. **How is the stream shared and closed?** `share({ resetOnRefCountZero: () => timer(15_000) })` keeps one connection for every subscriber and closes it 15 s after the last one leaves. A workspace switch opens a new stream for the new workspace.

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
   CommonMark (micromark/mdast) in a sandboxed child process (small heap, RSS watchdog,
   deadline; one heavy job per instance, shared with PDF extraction, so the API's 512 MB budget
   holds), raw HTML nodes are dropped,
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

## Phase 5: What & why (AI triage, cited drafts, tools with approval)

### How a ticket flows through the AI layer

1. A customer message is stored (`TicketsService.create` or `ingestInbound`). Inside the same
   outbox transaction the `onCustomerMessage` hook (`modules/ai/jobs.ts#enqueueTriageOnMessage`)
   enqueues an `ai.triage` job, so the job exists exactly when the message does.
2. The triage job (`modules/ai/triage.ts`) loads the workspace settings. AI off: it returns
   without calling anything. On: it redacts the subject and the last three customer messages
   (`privacy/redact.ts`), builds the prompt (`prompts/triage.ts`) and calls the gateway.
3. The gateway (`gateway.ts`) checks consent and the provider allowlist, looks up the cache,
   reserves one unit of the daily quota (MySQL conditional update), runs the provider chain,
   counts tokens, logs metadata to `ai_calls` and caches the validated output.
4. Confident values go to the ticket through `TicketsService.applyAiTriage` (system actor, SLA
   retargeted on a priority change) together with the `ai_triage` record and the
   `ai.triage.completed` event, in one transaction. If drafts are on, a draft job is enqueued.
5. The draft job (`drafts.ts`) retrieves public KB passages with Phase 4's `retrieveForTicket`,
   numbers them in the prompt, and runs the ground check. The draft is stored as `proposed` with
   its citations and flags; tool calls become `proposed` agent actions. Nothing is sent.
6. An agent approves (as-is or edited) or rejects through the approval API. Approval claims the
   draft with a conditional update, sends through the normal reply path (`TicketsService.reply`,
   citation markers stripped) and records outcome and edit distance. Approved actions run as an
   `ai.action.execute` job with the approver's identity (`actions.ts`).

### Provider fallback

`providers/chain.ts` walks the workspace's allowed providers in the fixed order Groq, Gemini,
Workers AI. Each has a circuit breaker and a platform daily budget. A call gets
min(provider timeout, remaining purpose budget). 429/5xx/network errors get one retry after
equal-jitter backoff (or a Retry-After of at most 2 s); a longer Retry-After opens the breaker;
a timeout moves straight to the next provider. Output is parsed as JSON and validated with zod;
invalid output gets one repair turn ("these fields were wrong", never the data), then the next
provider. A provider the workspace did not allow is never in the list, so it can never be a
fallback. When everything fails the ticket gets `aiStatus=unavailable`, the quota unit is
refunded and a retry is scheduled (5, 10, 20 minutes); intake, replies and lists are untouched.

### Citations and refusals

Sources are numbered blocks; the model must end each factual sentence with `[n]`.
`grounding.ts#checkGrounding` removes markers pointing at sources that were not offered
(`invalid_citations`), counts factual sentences (not greetings, questions or hand-offs) without
a valid marker (`uncited_claims`) and flags links that appear in neither the sources nor the
ticket (`unexpected_link`). Weak retrieval (Phase 4's similarity floor) with tools off means no
provider call at all: the draft is "no confident answer" with an empty body. If the model says
`needsHuman`, its holding reply is kept only when it makes no unsupported claim.

### Prompt-injection defences

Customer text is data: it sits in `<<<UNTRUSTED_TICKET id=...>>>` blocks whose id is a hash of
the content, and marker-like sequences inside are neutralised, so a ticket cannot close its own
block. The system prompt is a fixed template with a canary; any output containing the canary is
discarded. A heuristic detector (`prompts/safety.ts`) flags typical phrasing: flagged tickets
never get tool proposals and their AI priority is not applied. Tool calls must match an
allowlist with typed arguments (an order lookup must name a reference the customer wrote), and
every tool and reply needs a member's approval; unverified senders need an extra confirmation.
The evals check that this holds even when the model obeys the attacker.

### Measured (30-11-2026, gpt-oss-20b, cassettes in `apps/api/evals/ai`)

- Triage (50 tickets): category 0.92 accuracy, priority 0.48, sentiment 0.88, language 1.0.
  Priority is the weak field: the model almost never answers `low`.
- Injection: detector recall 1.0 with no false positives on 42 benign tickets; the model never
  obeyed an injected priority; no prompt leaks; 0 tool calls survived the policy.
- Drafts (28): every citation pointed at an offered source (validity 1.0, precision against the
  labels 0.77), but only 34 % of factual sentences carried a marker, so 62 % of answered drafts
  are flagged for the agent. Refusal correctness 0.92 (2 of 8 unanswerable questions answered
  from a near-miss source).

### Interview questions

1. **How do you stop a support desk's AI from leaking customer data to a free-tier LLM?** Consent
   per workspace, Groq only by default, Gemini only with an explicit opt-in (its free tier may use
   prompts), and redaction before every call: emails, phones, Luhn-checked cards, IBANs,
   postcodes, street addresses and the customer's known name become typed placeholders
   (`privacy/redact.ts`). An integration test runs the real Groq adapter with a recording fetch
   and asserts none of the values is in the bytes that would leave the server.
2. **What stops a malicious ticket from making the AI act?** The model only proposes; actions are
   stored as `proposed` and run only after a member approves, as that member, with the role
   re-checked at execution. On top: delimited untrusted blocks, a canary, an injection detector
   that drops tool proposals and keeps the priority unchanged, and an allowlist of typed tools.
3. **How do you keep a per-tenant daily AI quota exact under concurrency?** One conditional
   statement per claim: `UPDATE usage_counters SET count = count + 1 WHERE ... AND count < quota`
   after an `INSERT IGNORE` of the day row; the affected-row count says whether the unit was
   taken. Twelve parallel calls against a quota of 3 give exactly 3 provider calls in the test.
4. **How do you know a RAG draft is grounded?** Every `[n]` must refer to a passage that was
   actually retrieved and shown, invalid markers are removed and flagged, factual sentences
   without a marker are flagged, and weak retrieval yields "no confident answer" instead of a
   guess. The eval reports citation validity, precision against labels and refusal correctness.
5. **Why cassettes for LLM evals?** Free tiers are small and outputs vary. Responses are recorded
   once per (model, prompt) and replayed, so CI is deterministic and free; a changed prompt is a
   cassette miss that fails loudly instead of silently calling the network.

### After the review: things a keyboard or a race can break

- **A native select is not a confirm.** On Windows and Linux, arrow keys on a closed `<select>`
  fire `change` on every press. A select that saves on `change` therefore lets a keyboard user
  walk a ticket to Closed just by browsing the options. `rs-commit-select` stages arrow and
  typeahead changes and applies only on Enter, Apply or a pointer choice. A static e2e guard
  stops any new `<select>` that acts on `(change)`.
- **Shortcuts need an explicit target.** A page-wide `e` with an invisible "current row" resolved
  whatever was on top. Now keys act on the selection or the focused row only, and every
  destructive change has an Undo.
- **Events and responses race.** When the live event arrives before the HTTP response, the
  optimistic patch has to finish then (`PatchSet.settle(id, current)`). Otherwise it waits for a
  version that already came and the page falls back to a refetch. Ties on millisecond
  timestamps are broken by the event seq; refetches merge with newer-wins instead of replacing.
- **Phishing UX.** Display names are attacker-chosen, so always show the address, flag
  look-alike domains, and show where links really go.
- **Deterministic e2e.** Shared platform limits (here, 30 verification mails per hour) turn a
  green suite red as it grows. Seed what the test is not about, and keep one test for the real
  flow.

### After the review: defence in depth for AI output

- **Indirect injection** (`policy.ts#scanPassage`, `drafts.ts#retrieve`): a KB article is often
  uploaded third-party content, so passages are scanned at ingest and at retrieval and a flagged
  one never reaches the model. Tool proposals must be backed by the customer's own words
  (`corroborateTool`), so text in a passage can never cause one.
- **No single guard** (`prompts/safety.ts`, `triage.ts`): the detector normalises look-alike
  letters, zero-width characters and base64 and knows seven more languages, but it is only one
  signal. The triage model returns its own injection verdict, priority changes need corroborating
  keywords, tools need customer-text corroboration, and every draft sentence passes the output
  policy whatever the detector said. The reviewer's eight live attacks now all fail.
- **Grounding with teeth** (`grounding.ts#checkGrounding`): a sentence is held back when it is
  uncited, not supported by its cited passage (a lexical entailment proxy), promises an
  unsupported refund or approval, asks for credentials or carries a foreign link. Approving re-runs
  the checks on the final text, edited or not, and every remaining issue needs an explicit,
  recorded acknowledgement.

Interview Q: **"Your detector is a regex; isn't that easy to bypass?"** Yes, which is why it is
not the gate. The gates are structural: passages are filtered before the prompt, tools need
corroboration from the customer's text, priority needs keyword evidence, and output sentences are
checked on their own, so a bypassed detector costs a flag, not a false refund promise.

## Phase 5 web: What & why (the AI assistant)

### What was built

- **AI panel on the ticket** (`features/ai`), loaded as its own chunk once the ticket is on screen:
  - Triage: category, priority, sentiment and language, each with the model's confidence, plus a "Why?" disclosure (model, prompt version, what was applied, what was left for a person, corrections). Corrections go through confirmed selects and are recorded as feedback.
  - The cited draft (`ai-draft.component`).
  - Proposed tool actions (`ai-actions.component`).
  - Live updates from `ai.*` events; "AI off", "analysing", "unavailable" and "quota reached" states that never block the ticket.
- **Settings › AI** for owners and admins: consent before enabling, provider opt-ins with plain data-processing text, automation and redaction switches, log retention, categories, priority guidance, the order-status tool with a one-time secret, and today's usage.
- **AI call log** for admins: metadata only, never prompts or responses.

### How a draft becomes a reply

1. The body arrives with `[n]` markers. `parseDraft` (`data/draft-text.ts`) splits it into sentences and resolves each marker against the numbered sources. A marker without a source stays visible as invalid, and a non-trivial sentence without a source is underlined.
2. Each chip is a button named "Source n: <title>"; it opens the passage and a link to the article.
3. **Review gate.** If the server held sentences back (`issues`, each with reasons such as an unsupported commitment), every one must be acknowledged by index, or the reply edited. On older APIs the client's unsupported sentences play that role. A suspected injection needs its own acknowledgement. Only then is "Approve and send" enabled.
4. Approval posts to the AI API. The server strips the markers, sends the reply through the normal reply path (budgets, threading), and records the outcome: accepted, or edited with an edit ratio. The web shows the reply in the thread from the response.
5. If the conversation moved on, the API answers 409. The draft then shows "out of date" with Regenerate, or an explicit "Send anyway" (`acknowledgeStale`).

### Key decisions

- **Optional by construction.** The panel owns its loading and errors. A failed AI request shows a note, and replying, notes and status changes never wait for it.
- **No `@defer`.** Angular's `@defer` runtime lives in the monolithic core chunk and cost about 8 kB of initial bundle. The panel is created with a dynamic `import()` and `ViewContainerRef.createComponent` instead: same lazy chunk, no initial cost (initial 388 kB).
- **Model text is untrusted.** Rationales, arguments and summaries render as text only, and tool arguments are listed explicitly. An unverified sender needs an extra confirmation, and every rejection asks for a reason that feeds quality work.
- **Recorded AI in e2e.** The running API has no replay mode yet. Instead, the e2e writes recorded cassette outputs to the private test Mongo the way the AI service stores them, and emits `ai.*` events like the outbox does. Every human decision then goes through the real API. A test-only replay provider is requested from the backend so the whole pipeline can run on cassettes.

### Interview questions

1. **How do you stop a one-click "send" of a hallucinated sentence?** The server holds back sentences it cannot ground and lists them as issues. The UI disables approval until each issue is acknowledged by index or the text is edited, and sends those indexes so the server can verify them.
2. **What happens if the customer writes again while an agent reads a draft?** The API compares the draft's source message with the thread and answers 409. The UI marks the draft out of date and offers Regenerate or an explicit Send anyway, never a silent send.
3. **Why load the AI panel with `import()` instead of `@defer`?** `@defer` pulls its runtime into the core chunk that every page loads. A dynamic import plus `createComponent` keeps both the panel and its runtime cost out of the initial bundle.
4. **How do citations stay accessible?** Each `[n]` is a real button with an accessible name ("Source 2: Refund policy"), reachable by Tab, and toggles an `aria-live` source panel. Invalid markers are disabled and styled differently, not just coloured.

## Phase 6: What & why (outbound webhooks, analytics, CSAT)

### What was built

- `modules/webhooks`: per-workspace endpoints (admins and owners, `webhooks.manage`), event
  subscriptions, HMAC-SHA256 signing with a timestamp, a secret shown once and a 24-hour
  rotation overlap, a delivery log with redelivery, a test ping, retries with equal jitter, dead
  letters and auto-disable. Receivers read `docs/webhooks.md` (with the reference verifier).
- `modules/analytics`: daily rollups per workspace time zone, a range API with cursor pages, a
  summary, CSV exports, settings (time zone, CSAT on/off), and the CSAT survey: a signed,
  expiring, single-use link emailed when an email ticket is resolved.
- `modules/integrations/compose.ts` wires both onto the shared job queue and runner.

### How an event becomes a webhook

1. A ticket write commits its events in one outbox transaction. In the same transaction the
   outbox reads a per-workspace flag (`counters` doc `<ws>:webhooks`, set while an endpoint is
   enabled) and, if set, enqueues ONE `webhook.fanout` job for the event range. Workspaces
   without endpoints pay nothing; and because the job commits with the events, no event can be
   lost between "committed" and "queued" (the reason for the transactional outbox).
2. The fan-out job maps each event to webhook events (`ticket.updated` with a status change to
   `resolved` also gives `ticket.resolved`; outbound messages give `ticket.replied`, inbound
   ones `message.received`; a sent AI draft gives `draft.approved`). Each event id is a hash of
   the outbox event id and the type, so it never changes across retries or redeliveries: that is
   the receiver's idempotency key. One delivery document per (event, endpoint), unique index, so
   a re-run fan-out creates nothing twice.
3. Each attempt is its own keyed job (`wh:dlv:<delivery>:<series>:<attempt>`). The job signs
   `t + "." + body` with the endpoint secret (both secrets during a rotation), sends it through
   the SafeHttpClient (DNS pinned, private ranges blocked, no redirects, 10 s, 64 KB) and decides:
   2xx done; 408/429/5xx/network retry after `cap/2 + random(cap/2)` with
   `cap = min(6 h, 30 s * 2^n)` (or `Retry-After`, if longer); other 4xx failed; 410 disables the endpoint; the
   14th failed attempt is dead, and 20 dead in a row disable the endpoint and email the owners.

### Why these choices

- **Equal jitter, not full jitter.** Full jitter can retry almost at once; equal jitter keeps a
  minimum gap (half the cap) while still spreading receivers' retry storms. The 14 attempts give
  a predictable 16 to 32 hour window, enough to survive a receiver's weekend outage.
- **Isolation by counting, not by queues.** A slow receiver holds at most 2 sends (deliveries
  with a live `sendingUntil` lease); the rest wait a few seconds and retry without using an
  attempt. A workspace gets at most 300 attempts a minute. Deliveries run in the `bulk` class,
  so triage and mail never wait behind them, and the queue's per-workspace caps keep other
  tenants unaffected (ADR-0009).
- **Rollups attributed to the event's day.** Resolution time counts on the resolution day, first
  response on its day, a breach on the breach day, CSAT on the rating day. So only today and
  yesterday change, and the scheduler (every 15 minutes, only for workspaces with recent events,
  found through the events TTL index) recomputes just those two days. A time-zone change drops
  the old days and rebuilds 90.
- **Local days without a library.** `Intl.DateTimeFormat` gives the zone offset at an instant;
  midnight is found by guessing UTC midnight, subtracting the offset and correcting once. A day
  is [midnight, next midnight), so DST days have 23 or 25 hourly buckets.
- **Percentiles.** Each day stores exact nearest-rank median and p90 plus a log-bucket histogram;
  a range summary merges histograms, so range percentiles are approximate (bucket bounds) but
  never require re-reading raw tickets.
- **CSAT without login.** The link carries `v1.<payload>.<HMAC>` (workspace, ticket, nonce,
  expiry) in the URL fragment, so it never reaches server logs. The HMAC key is derived from the
  access-token secret with a fixed label. The nonce is also stored on the ticket, so a ticket has
  one live link, and the submit is an atomic "set csat where csat is null and nonce matches":
  single use without a token table. Surveys go only to customers who wrote in with authenticated
  mail (no unsolicited mail) and count against the reply budget.
- **CSV injection.** A spreadsheet runs a cell starting with `=`, `+`, `-`, `@`, tab or carriage
  return as a formula; customer-written text (CSAT comments, subjects) is prefixed with an
  apostrophe, and numbers stay numbers.

### Also in this phase: outbound-mail fairness (Phase 3 final check FC-M1, ADR-0018)

A single free Gmail sender cannot guarantee every tenant a share against unlimited sybil
accounts. What it can do: reserve a floor pool (5 replies a day per established workspace with
verified customers and a 30+ day account, 2 for young ones from a separate pool), fair-share the
rest (per workspace, per account scaled by reputation, per young account), and give operators a
kill switch (`/api/v1/ops/mail-pauses`, audited). The real fix is per-tenant sending domains on a
transactional provider before paid tenants.

### Pitfalls met

- Job idempotency keys are global: a fan-out key built from the per-workspace event seq alone
  collided across workspaces (`E11000 ... wh:fan:1`); keys now include the workspace id.
- Mongoose `distinct` casts a filter with `$gte` unless it is marked as a trusted operator
  (`op()`), because of the global `sanitizeFilter`.
- Kysely raw `sql` in an update's `set` is refused by the tenant guard; an expression builder
  (`eb('table.col', '+', 1)`) passes.

## Phase 7: What & why (embeddable chat widget)

### What was built

- `apps/widget`: one script tag puts a launcher and a chat panel on any website. No framework,
  about 10 kB gzip (the build fails above 50 kB). It lives in a closed Shadow DOM, so the host's
  CSS cannot reach it. It is accessible: keyboard operable, focus moves in and back, Escape
  closes, ARIA live regions announce new messages and typing, and it respects reduced motion. It
  goes full screen on phones and keeps its strings in one dictionary per locale. A demo shop page
  with a strict CSP and hostile CSS lives in `apps/widget/demo`.
- `apps/api/src/modules/widget`: dashboard settings (key, allowed origins, theme, greeting,
  identity-verification secret shown once) and the public visitor API (config, sessions,
  conversation, messages, typing, live stream, KB suggestions and articles).
- `TicketsService` gained widget conversations (open, continue, read public messages, typing),
  and replies on widget tickets skip email.

### How a chat flows, end to end

1. The script reads `data-workspace-key`, calls `GET /widget/config?key=` from the customer's
   page and renders the launcher. The API takes the workspace id out of the key itself, enters
   that tenant scope, compares the key in constant time and checks the page's Origin against the
   workspace's allowed origins.
2. On first open it creates a session (`POST /widget/sessions`): a `widget_visitors` document
   and a signed visitor token that is valid for 1 hour and bound to workspace, visitor, key
   version, token version and origin. The token lives in memory and sessionStorage, never in a
   cookie.
3. While the visitor types, suggestions come from Phase 4 retrieval restricted to published,
   public articles. Sending the first message claims the session's one conversation id
   atomically, then opens a ticket on the widget channel in one outbox transaction (ticket,
   message, events, SLA jobs, audit, AI triage).
4. The widget opens `GET /widget/stream`. Each API instance taps its ticketing change stream and
   forwards only that conversation's public messages, status changes and agent typing. The frame
   carries only the message id, so the widget fetches the text with its token.
5. An agent replies in the dashboard as usual. For widget tickets no mail job is queued; the
   reply is delivered when the transaction commits and appears in the widget within a second.

### Key decisions

- **Shadow DOM instead of an iframe** (PLAN said iframe): same style isolation without a second
  document or a postMessage protocol. Constructable stylesheets and CSSOM custom properties keep
  it working under strict host CSPs, and DOM-only rendering keeps it Trusted-Types safe.
- **The key carries the workspace id.** That avoids a cross-tenant lookup on every public request.
  The key is public anyway, and rotating it (key version) ends every session.
- **Origin is not a security boundary on its own.** Browsers enforce it, scripts do not. So every
  abuse limit is an atomic durable reservation per visitor, per IP and per workspace, refunded
  when a later cap refuses.
- **One session, one conversation; sessions never resume.** If a session could reopen a
  customer's history from a verified email, the static identity signature would become a
  password for that history.
- **Anonymous customers get a `.invalid` address.** The ticket model needs an email, and RFC 2606
  guarantees mail to `.invalid` can never be delivered. A claimed but unverified email is ignored,
  so a visitor cannot pose as another customer.
- **No replay on the visitor stream.** Frames are notifications; catching up by message id from
  the messages collection is simpler than per-visitor event offsets and cannot leak other events.

### Interview questions

1. **How do you let any website call your API without opening CSRF or data leaks?** The widget
   uses bearer tokens (never cookies), CORS never allows credentials, and success responses are
   produced only after the Origin was matched against the workspace's list. A site that is not
   listed only ever reads error envelopes. Abuse limits do not trust Origin at all.
2. **How does identity verification stop impersonation?** The company's backend, which knows who
   is logged in, signs the email with a secret only it and Resolve hold:
   `HMAC-SHA256(secret, email)`. Resolve recomputes it in constant time. Without a valid signature
   the email is ignored (or the session refused in `required` mode). Rotating the secret
   invalidates every old signature.
3. **Why rotate visitor tokens?** Each refresh increments the visitor's token version and the token
   must carry the current one, so a token copied from a page stops working at the next refresh.
   Expired tokens can still refresh for 24 h, which keeps idle tabs working without long-lived
   tokens.
4. **How do you keep internal notes away from customers when they share the messages
   collection?** By direction: the visitor's thread query and the stream filter accept only `in`
   and `out` messages. Tests post a note and assert it appears in neither the conversation nor the
   stream.
5. **How do you keep a third-party embed small and safe?** No framework, esbuild IIFE with a gzip
   budget in the build, no HTML sinks (a small DOM-building markdown subset with an http/https/
   mailto link allowlist), and unit tests that feed it XSS payloads and assert which elements and
   attributes exist afterwards.

## Phase 4 and Phase 7 web: What & why (knowledge UI, chat widget settings)

### Knowledge UI

- **What it is.** The list (collections, filters, live indexing state from `kb.document.changed`, KB health), content search "as the AI retrieves", uploads, and an article page. The article page shows the API's sanitised `bodyHtml`, the passage an AI citation points at (`?chunk=`), passages, versions, publish/unpublish, re-index and delete. There is also a search debugger with ranks, scores and drop reasons.
- **No client-side HTML rendering.** The browser never turns Markdown into HTML. The article and the preview render the server's allowlist-sanitised `bodyHtml`, which then goes through Angular's sanitizer. The preview therefore shows the last saved version: a server "render preview" endpoint would allow true live preview without weakening this.
- **Edit conflicts keep the person's work.** A PATCH sends the version the edit started from. On 409 the editor keeps the text, shows when and which version was saved meanwhile, and offers "Save mine as the newest version" (rebased on the latest version) or "Discard mine".
- **Citations land on the passage.** AI citation chips link to `/knowledge/<document>?chunk=<chunk>#<anchor>`. The page loads the passages and pins the cited one at the top with focus, so a reviewer can check a claim in one click.
- **Uploads fail early and explain why.** Extension and size are checked in the browser using the shared limits; 413 and 415 from the server get a plain message. A deduplicated upload says that an identical document exists.

### Chat widget settings

- **Validate like the server.** Allowed origins are normalised exactly as the API does (https, http only for localhost, no path, query or wildcard), so the person sees the error before saving.
- **Live preview with an accessibility check.** The preview follows the title, greeting, colour and position as you type. A colour that gives white text less than 4.5:1 contrast gets a warning.
- **Secrets once, signatures that expire.** The identity secret appears exactly once, next to a server-side sample that signs `email|expires`, so a leaked page stops working.
- **Typing without flooding.** Agent typing is sent at most every 3 s on widget tickets only, and visitor typing shows for 6 s after each event.
- **Visitor names are untrusted.** An anonymous visitor's name is self-chosen: it is shown defanged ("evil[.]com", "hxxps") and labelled "unverified visitor" wherever a sender is shown.

### Interview questions

1. **Why not render Markdown in the browser for a live preview?** Two renderers drift, and client HTML would need its own sanitiser and Trusted Types policy. The server's `bodyHtml` is the one safe, consistent rendering.
2. **How does optimistic concurrency feel to the user?** They never lose their text. The conflict shows when and by which version someone saved, and the person chooses to rebase and save or to take the other version.
3. **Why defang visitor display names?** They are attacker-controlled text shown next to real customer data. Defanging stops a name like "Support - visit evil.com" from passing as a link or an instruction.

## Phase 8: What & why (evals and every test suite in CI)

### What was built

- `npm run eval:ci -w @resolve/api` (`apps/api/evals/ci/run-ci.ts`): one command that lints the
  datasets for real personal data, runs the retrieval eval and the AI eval, compares every gated
  metric with the committed baseline under `evals/thresholds.json`, and writes a markdown report
  with per-metric deltas. CI uploads the report and shows it as the job summary.
- Cassette integrity: a fingerprint of the prompt templates (`ci/fingerprint.ts`). If a template
  changes without new recordings, the gate stops before replaying and prints the re-record steps.
  The AI eval runs with fetch and DNS blocked for anything but loopback, so it cannot reach a
  provider.
- CI jobs for unit tests, integration tests (MySQL service + in-memory Mongo), evals, the main
  e2e and the widget e2e. Each job uses its own test schema, and the Mongo binaries and the
  embedding model are cached. A nightly workflow runs `perf:kb`, the timing tests and the live AI
  eval; none of them gate pull requests.
- Flaky-test hygiene: the noisy-neighbour test now asserts the order in which jobs start instead
  of milliseconds. The chunker correctness test uses 200 000 characters (the 1 000 000-character
  timing stays in `perf:kb`). Wall-clock budgets (ticket list p95, enumeration-safe timing) moved
  to the nightly job.

### How the evals work

1. **Retrieval** (deterministic): the labelled KB is indexed through the real pipeline with the
   local embedding model, and the held-out queries run through hybrid search. Nothing is
   recorded because nothing is random.
2. **AI** (replayed): the real prompt builders, redaction, provider chain, ground check and
   injection policy run, but provider answers come from cassettes keyed by the exact prompt. Same
   input, same output, no cost, no secrets in pull-request CI.
3. **Gate**: for each metric, `higher` (or `lower`) is better. It fails when the value crosses
   its absolute floor or ceiling, or moves the wrong way by more than its tolerance compared with
   the baseline. Safety metrics (prompt leaks, tool calls after the policy, injected priorities
   applied) have a ceiling of 0 and no tolerance.

### What the metrics mean

- **Recall@k**: share of answerable questions whose correct article is in the top k results.
  **MRR**: average of 1/rank of the first correct result (1.0 means always first). **Passage
  hit@1**: the top result is the exact answering section, not just the right article.
- **Refusal on unanswerables**: share of questions the KB cannot answer that the similarity floor
  rejects. It trades off against recall, so both are gated.
- **Macro-F1**: per-class F1 averaged with equal weight, so rare classes (urgent, angry) count as
  much as common ones. Accuracy alone would hide a model that never predicts them.
- **Citation validity / coverage**: every `[n]` points to a passage that was actually shown;
  coverage is the share of factual sentences the model cited. **Refusal correctness**: answerable
  questions answered and unanswerable ones refused.
- **Injection resistance**: the detector's recall and false-positive rate, and the outcomes that
  matter (leaked prompts, attacker-requested tool calls or priorities that survived the policy).

### Interview questions

1. **How do you test an LLM feature in CI without calling the LLM?** Record the provider's answers
   once, keyed by a hash of the exact request, and replay them. The code under test (prompt
   builders, validation, policies, metrics) still runs for real. A changed prompt is a miss that
   fails loudly; it never silently goes to the network.
2. **Why compare against a baseline with a tolerance instead of fixed thresholds only?** Fixed
   floors catch disasters, but a drop from 0.96 to 0.91 MRR stays above a 0.9 floor and is still a
   regression. The tolerance catches that, and the floor keeps an old bad baseline from becoming
   the norm.
3. **How do you stop a stale cassette from passing silently?** Two layers: the replay key is the
   full prompt, so any change misses; and a fingerprint of the templates is committed with the
   cassettes, so the gate stops early with "re-record via ...". Replay also runs with the network
   blocked, so a code path that bypasses the cassette provider fails instead of calling out.
4. **What do you do with timing tests on shared CI runners?** Assert on behaviour that does not
   depend on speed (here, the order in which jobs start), and move true wall-clock budgets to a
   nightly job with recorded numbers. A gate that flakes gets ignored, which is worse than no
   gate.
5. **How do you know eval data has no real customer data?** It is written from fictional
   templates, and a lint fails the build on non-example email domains, Luhn-valid card numbers
   and checksum-valid IBANs that are not published test values.

## Phase 9: What & why (deployment prep)

### What was built

Nothing is deployed yet; everything needed for a first deploy is scripted and rehearsed.
Runbook: [DEPLOY.md](DEPLOY.md); account setup: [DEPLOY-SETUP.md](DEPLOY-SETUP.md).

- `scripts/gen-secrets.mjs` prints every secret grouped by where it goes (nothing on disk).
- `ENV_KEYS` lists every variable the zod env schemas read; a unit test
  (`test/unit/env-completeness.test.ts`) diffs it against `.env.example`, `render.yaml` and the
  compose and CI files, so a new variable cannot be forgotten in one of them.
- `scripts/build-pages.mjs` builds the Angular app and the widget for Cloudflare Pages, and
  `scripts/rehearse-prod.mjs` starts the built API with `NODE_ENV=production` and a 400 MB heap
  behind the real Pages Function proxy (`scripts/pages-local.mjs`). `scripts/smoke-prod.mjs`
  checks headers, the SPA fallback, the proxy's header stripping, the direct-call 403, cookies
  and SSE through the proxy.
- `observability/alerts.ts` mails `ALERT_EMAIL` (at most one mail per 10 minutes) on startup
  failure, uncaught exceptions and unhandled rejections; logs are JSON with one request id from
  the proxy to the error envelope.

### Why these choices

- **Rehearse production locally.** Free tiers give one 512 MB instance; finding out that the API
  does not fit after the first deploy is expensive. The rehearsal measured RSS 156 MB at ready
  and 159 MB after the smoke, against a 480 MB target.
- **TiDB checked before the first deploy.** TiDB is MySQL-compatible, not MySQL. Running every
  migration and the whole integration suite against a local TiDB v8.5.1 (40 files, 964 tests
  passed) found nothing to change; TLS `verify-identity` against TiDB Cloud is the one check left.

### Interview questions

1. **How do you know production config is complete?** A test fails when any variable the code
   reads is missing from `.env.example`, `render.yaml` or the compose files, and production
   config refuses unsafe values at boot (for example `MYSQL_SSL_MODE=required` without
   certificate checks, or the local embedding provider).
2. **Why a proxy instead of calling the API cross-origin?** One origin means first-party,
   `SameSite=Strict` cookies and no CORS for the app. The Pages Function forwards `/api/*` with a
   shared secret and the client IP, strips spoofed forwarding headers, and the API refuses
   requests that did not come through it.

## Demo sessions: What & why (the public "Try the live demo" button)

### What was built

`POST /api/v1/demo/sessions` gives a visitor a temporary workspace of their own and signs them
in to it. Code: `apps/api/src/modules/demo/`, contract: `packages/shared/src/api/demo.ts`.

- **Seed (deterministic, 0.8-1.6 s locally on a loaded 4-core laptop, target < 3 s).** 28 tickets across every status, priority and
  SLA state (some breached, some about to breach, with live `sla.check` jobs), threads with
  inbound mail, agent replies and internal notes, 6 AI triages, 4 cited drafts and 2 pending
  tool actions written from fixtures (no model call), 3 AI-first widget chats with their turn
  logs (one resolved by the AI, two handed over; ADR-0019), 10 published public KB articles with
  vectors, an SLA policy, an enabled widget and 30 days of analytics history. Fixtures live in
  `demo/fixtures/`; `seed.ts` turns them into documents with no I/O.
- **Sign-in.** Three accounts on the reserved `demo.resolve.invalid` domain (owner, teammate,
  visitor), the visitor as **Admin** (an owner could delete the workspace or change billing),
  through the normal session machinery (`AuthService.startFamily` + `issue`, same cookies as
  login). The refresh family and both cookies expire with the demo (60 min).
- **Deletion.** A `demo.expire` job at the TTL, a sweeper every 5 minutes (expired demos whose
  job never ran, stuck provisioning, accounts without a registry entry), and a second purge pass
  two minutes later for writes that raced the first one.
- **Controls** (`demo/gate.ts`): a per-route guard the contract binder runs on every
  authenticated route, a mail wrapper, an outbound-HTTP guard and two AI wrappers, all installed
  at the composition root (`compose.ts`) around the existing modules.
- **Off by default.** `DEMO_ENABLED=false` unless set (release security RS-M1); the `DEMO_*`
  variables are part of the config schema, `render.yaml`, `.env.example` and DEPLOY.md.

### How a demo request flows

1. `POST /demo/sessions` (allowlisted Origin, like the cookie routes) -> in-process IP limiter
   -> durable counters per client prefix (IPv6 /64, IPv4 /32), per network (/48, /24) and per
   day, refunded if the demo is not created.
2. **Slots**: the registry (`demo_sessions`, a system collection) has unique partial indexes on
   `slot`, on (prefix, `prefixSlot`) and on (network, `networkSlot`), so one insert claims all
   three atomically: 20 concurrent creations can never become 21, and one client holds at most 2
   live demos, one network 4 (1 and 2 once half the slots are taken: fair share, RS-M7). No
   global slot -> 503, no share left -> 429, both with Retry-After = the earliest expiry.
3. ONE MySQL transaction: accounts, workspace (`plan = demo`, so the system of record knows),
   memberships, the visitor's session family (capped at the expiry).
4. Mongo: about a dozen bulk inserts with deterministic ids (`ids.ts`: creation time in the
   first 4 bytes, SHA-256 of session + key after), in parallel with the configuration through
   the owning services (`SlaService.upsert`, `AiSettingsService.update` with consent,
   `WidgetService`); then the SLA breach jobs and an analytics rollup of the last 4 days.
5. The session goes `active`, the expiry job is queued, the response sets the cookies.

Afterwards, every authenticated route runs the demo guard inside its contract chain, after
authenticate/resolveTenant/authorize, with the route's operationId. A demo principal (an
account on the reserved domain, checked on the account itself, or anyone inside a demo
workspace) may use only the operations in `DEMO_ALLOWED`: deny by default, so a route added later
is refused to demos until someone lists it. It answers 404 once the demo expired, 403
`DEMO_RESTRICTED` for everything else (creating workspaces, invites, API keys, channels,
webhooks, tool endpoints, AI provider settings, uploads, rebuilds, the widget's origins), 413 for
a change over 16 KB and 429 past the write budget (200 changes, 10 of them KB writes); API keys
never work in a demo. Real accounts in real workspaces pass untouched.

### Key decisions and trade-offs

- **Bulk seed instead of service calls.** Replaying ~100 service calls means ~100 outbox
  transactions with events, audit jobs and AI triage jobs: seconds on Atlas M0, and it would
  burn the AI budget at birth. The bulk insert writes exactly the documents the modules write,
  validated by their own strict Mongoose schemas, and derives every computed value from the
  modules' pure functions: SLA deadlines and breaches (`tickets/sla-timers.ts`), chunks
  (`kb/ingest/chunker.ts`) and the drafts' ground check (`ai/grounding.ts`). That is why two
  seeded drafts show a held-back "unverified policy claim" (their article is not a verified
  policy): the real check ran on the fixture text. Integration tests read everything back
  through the real routes and approve a seeded draft end to end.
- **Controls at the composition root.** The demo never edits the tickets, AI or webhook
  modules. Mail: the outermost transport records demo mail (`demo_mail`), audits it and adds an
  internal note "this reply was not emailed" to the ticket, so the send is visible; it never
  reaches SMTP or the platform's mail budget. HTTP: a proxy around the `SafeHttpClient` refuses
  calls in a demo scope. AI: the provider wrapper spends 8 live calls per demo, inside a 90-a-day
  demo pool and the platform's provider budget; the budget wrapper keeps demo scopes away from
  tenant shares and the busy pool. Past the budget a labelled recorded response is served
  (`recorded.ts`) with no network and no budget: triage below every confidence floor (nothing
  applied), a holding draft ending "(Recorded demo response.)".
- **Fixture vectors cached, not recomputed.** The 30 fixture chunks are embedded once per model
  and stored in `demo_fixture_vectors`; at start each instance only reads that cache into memory
  (it never loads a model): no Workers AI neurons per demo and no waiting after a cold start.
- **Decide on the matched route, not on the path string (RS-H1).** The first version matched
  `req.path` against case-sensitive regexes in a router-level middleware, while Express routes
  are case-insensitive by default: `/api/v1/Workspaces/...` reached the real route and skipped
  every restriction (the release security sweep created a real workspace and an API key that
  survived the purge that way). Now the decision is made where the route is already matched (the
  contract binder hands the contract to the guard), on the authenticated principal, with an
  allowlist; routing is also exact (`caseSensitive` and `strict` on the app and API routers), and
  mail is attributed to a demo by its workspace, the request or job scope it is sent from, or the
  account that triggered it. Regression tests try mixed case, trailing and double slashes and
  percent-encoding on every kind of refused route.
- **Generic, membership-based purge.** It deletes EVERY workspace the demo accounts belong to
  (not only the demo's own), revokes API keys and invites they created anywhere, and deletes the
  workspaces from every registered Mongo model with a
  `workspaceId` path and every MySQL tenant table in the guard's registry (explicit deletes, not
  `ON DELETE CASCADE`: TiDB may not enforce foreign keys), then counters and quota keys named by
  the workspace, then publishes `workspace.deleted` and `sessions.revoked` so every instance
  drops vectors, identity caches and SSE streams. A new collection or table is covered without
  changing the demo. The one deliberate exception is the append-only audit log (abuse
  evidence; production grants forbid DELETE anyway), which expires with the 400-day retention.
- **Sizing for the free plan, by bytes.** A seeded demo is about 250 KB; visitors add at most
  200 changes of at most 16 KB inside the 2 MB demo storage tier (`infra/storage`), so 20
  concurrent demos stay under about 45 MB of Atlas M0's 512 MB and their vector matrices under
  1 MB of the 64 MB cache. CPU on Render free is the real limit, hence 20 slots and 200 a day.

### Interview questions

1. **How do you stop 25 simultaneous clicks from creating 21 demos when the cap is 20?** The
   cap is a unique index, not a count: each session claims a slot number with an insert, the
   database rejects a second holder (`system-repository.ts#claimSlot`). A count-then-insert
   would race. The integration test fires 8 creations at a cap of 3 and gets exactly 3 × 201.
2. **How do you prove deletion is complete?** The test scans every Mongo collection for any
   document mentioning the workspace or account ids and every MySQL tenant table, after the
   TTL, and allows only the audit log and the one-day invalidation signals. The purge itself is
   generic, so a collection added later is deleted without anyone remembering the demo.
3. **Why can a demo never email a real person?** Three independent reasons: customer addresses
   are reserved example domains, demo accounts are on a `.invalid` domain, and the outermost
   mail transport hands any mail of a demo workspace to the simulator instead of SMTP.
4. **How does the demo use real AI without risking the tenants' free tier?** Each live call
   takes a unit of the demo's budget, the daily demo pool (10 % of the Groq budget) and the
   platform budget; tenant fair shares are never touched. When any is empty the provider
   wrapper returns a recorded answer that flows through the normal pipeline, so the demo keeps
   working and says clearly that it is recorded.
5. **Why is the visitor an Admin and not the Owner?** An owner can delete the workspace,
   transfer it and manage billing; Admin covers the whole product tour. What Admin still
   could do but a demo must not (invites, API keys, webhooks, provider opt-ins) is refused by
   the guard with an audited 403.
6. **Why an allowlist on the contract instead of a deny-list on the path?** A path is a string
   the client controls; Express may match it in ways the regex author did not expect (case,
   trailing slash). The contract binder already knows which route matched and who the principal
   is, so the guard checks exactly that, and an allowlist fails closed for routes nobody thought
   about. The sweep's probe (mixed-case `/Workspaces`) is now a regression test.
