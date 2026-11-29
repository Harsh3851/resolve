# Resolve delivery plan

Each phase is built by its owner team and closed only by an **independent review gate**
(a reviewer who did not build it). A phase may start when its dependencies are Accepted.
Universal Definition of Done for every phase:

- `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run e2e` green
  locally and in CI; no skipped tests without a tracked open item.
- New inputs validated by zod schemas in `packages/shared`; new errors use the shared codes.
- Every tenant-owned query goes through a tenant-bound repository (ADR-0007) and has a
  cross-tenant negative test.
- No TODOs, stubs or fake success paths; feature flags only for incomplete UI.
- Docs updated (ARCHITECTURE/ADR when a decision changes, PROGRESS always).
- Conventional Commits, small and logical.
- Dependency gate: CI runs a blocking `npm audit --omit=dev --audit-level=high` through
  `scripts/audit-gate.mjs`; any exception lives in `audit-exceptions.json` with advisory id,
  justification, compensating control and expiry date (Angular 19.2 advisories: ADR-0015).
  A non-blocking full-tree `npm audit` report runs alongside.
- MySQL integration suites fail (not skip) when `CI` or `REQUIRE_INTEGRATION=1` is set.

Required negative-test vocabulary used below: **XT** = cross-tenant access returns 404 and
leaks nothing; **RBAC** = each role below the required one gets 403/404; **VAL** = invalid
input returns 400 `VALIDATION_FAILED` with field paths; **RL** = rate limit returns 429.

| #   | Phase                                           | Owner team                        | Depends on |
| --- | ----------------------------------------------- | --------------------------------- | ---------- |
| 0   | Foundation                                      | Architecture + DevOps             | -          |
| 1   | Design system + app shell                       | UI/UX + Frontend                  | 0          |
| 2   | Auth, tenancy, RBAC                             | Backend (identity) + Frontend     | 0, 1       |
| 3   | Tickets, inbound email, realtime board          | Backend (core) + Frontend         | 2          |
| 4   | Knowledge base + RAG                            | Backend (AI/data)                 | 2          |
| 5   | AI layer, triage, drafts, agent tools, approval | Backend (AI) + Frontend           | 3, 4       |
| 6   | Outbound webhooks + analytics                   | Backend (integrations) + Frontend | 3, 5       |
| 7   | Chat widget                                     | Frontend (widget) + Backend       | 3, 5       |
| 8   | Evals in CI                                     | AI quality                        | 4, 5       |
| 9   | Hardening, performance, a11y, DevOps readiness  | Security + Perf + DevOps          | 1-8        |

## Phase 0: Foundation (Architecture + DevOps)

Scope: architecture + ADRs + plan; npm workspaces; strict TS; ESLint/Prettier; shared zod
package; API skeleton (config fail-fast, pino + request ids + redaction, helmet, CORS
allowlist, per-IP rate limit, validation helper, central error handler, `/health`, `/ready`
with MySQL + Mongo checks, graceful shutdown, Kysely migrator); Angular 19 placeholder shell;
Playwright smoke; dev Mongo script; Dockerfiles, compose, CI workflow. Added by the Phase 0
review: tenancy scope context + runtime Mongoose and Kysely tenant guards (ADR-0007),
`strictQuery: 'throw'`, nginx security-header snippet + CSP with Trusted Types, audit gate,
`rawRoutes` pre-body-parser mount point, header-allowlist access logging, drain delay. Added
by the re-review (ADR-0016): Cloudflare Pages `_headers` generated from the nginx snippet
(`scripts/gen-pages-headers.mjs`, sync check `scripts/check-headers.mjs` in lint), Pages Function
proxy (`apps/web/functions`), API proxy gate (`PROXY_SHARED_SECRET`, client IP from the verified
header), production MySQL `verify-identity`, `runAsSystem` allow-list + audit, CTE-shadow and
document-write tenancy fixes.
Acceptance: all root scripts green; MySQL integration tests run against `resolve_test`;
`/ready` 200 with both stores up and 503 with either down; E2E smoke passes; a green CI run
(including the `compose-smoke` job: `docker compose -f docker-compose.yml -f
docker-compose.ci.yml up -d --wait`, one-shot `migrate` service running
`node dist/scripts/migrate.js latest`, readiness check, security headers asserted on `/`, a
deep link and a hashed asset through nginx, Playwright with `E2E_EXTERNAL=1` against
http://localhost:8080) once a remote exists. Re-review additions: `_headers` sync check green
(fails when `_headers` drifts from the snippet); Pages proxy unit tests (stream pass-through,
forwarding headers stripped and replaced, body limit by Content-Length and by chunked count,
time-to-headers timeout 504, upstream failure 502, no redirect following, https-only
`API_ORIGIN`); API proxy-gate tests (missing/wrong secret 403, probes exempt, client IP from
the header, invalid IP rejected, production config requires the secret); staging verification
at the first Pages deploy (Harsh approves): header/CSP E2E with
`E2E_EXTERNAL=1 E2E_WEB_URL=<Pages preview URL>`, refresh cookie first-party, SSE through the
proxy.
Negative tests: invalid/missing config exits non-zero listing every issue without values;
production rejects http CORS and empty DB password; unknown route 404 envelope; malformed
JSON 400; oversized body 413; unexpected error 500 without message/stack; unlisted CORS
origin gets no CORS headers; per-IP 429; unsafe inbound request id replaced; readiness
timeout reports `down`; wrong MySQL credentials report `down` without leaking the error.
Review additions: uppercase `HTTP://` CORS origin rejected in production; `TRUST_PROXY=true`
rejected in production; two IPv6 addresses in one /64 share a rate-limit bucket; preflights
are rate limited; typo'd Mongo filter key throws; one test per tenancy bypass vector
(operator filters, foreign/no scope, insertMany, bulkWrite, distinct, aggregate
`$lookup`/`$unionWith`/`$graphLookup`/`$facet`/`$out`, Kysely OR/IN/missing join
predicate/unscoped subquery/raw SQL/foreign insert/unknown table); raw route reads > 1 MB while
JSON stays capped at 1 MB; secrets in headers/query never reach the access log; `/ready`
returns 503 during the drain delay; admin cannot demote an admin or owner. Re-review: a CTE
named after a tenant table is rejected; saving a hydrated document with a foreign `_id` does not
touch the other tenant's document; own-document `deleteOne`/`updateOne` succeed; `runAsSystem`
imported outside infra/`system-repository.ts` fails lint and every call reaches the auditor;
production rejects `MYSQL_SSL_MODE=required` and `disabled` without `MYSQL_ALLOW_PLAINTEXT`.
Gate: Architecture reviewer + DevOps reviewer sign off docs and scaffold.

## Phase 1: Design system + app shell (UI/UX)

Scope: design tokens (CSS custom properties: colour, type scale, spacing, radius, elevation,
motion; light + dark), Angular Material M3 theme mapped to tokens, layout shell (top bar,
workspace switcher slot, nav rail, content), routing skeleton with lazy features, empty /
loading / error / offline states, toast + confirm dialog services, typed API client base
(error envelope parsing via shared schemas), SSE client skeleton per ADR-0008 (against a
mocked stream), Storybook-free component gallery route (dev only).
Acceptance: shell responsive 360 px to 1920 px; keyboard navigable; axe clean on shell
routes; initial JS within budget; visual baseline screenshots in Playwright.
Negative tests: API error envelope renders a user-safe message with request id; offline and
5xx states; 404 route; reduced-motion respected.
Gate: UX review (heuristics + a11y) and Frontend architecture review.

## Phase 2: Auth, tenancy, RBAC (Backend identity + Frontend)

Entry criteria: TiDB compatibility spike (DevOps + Backend identity) against TiDB Cloud
Starter: utf8mb4 collations (incl. the normalised `utf8mb4_bin` email column), foreign keys,
`SELECT ... FOR UPDATE` in the refresh rotation transaction, `INSERT ... ON DUPLICATE KEY
UPDATE`, and the Kysely migrator up/down. Findings recorded in PROGRESS; any gap gets an ADR.
Scope: MySQL migrations (`users, workspaces, memberships, invites, refresh_tokens,
email_tokens, api_keys`); sign-up (creates workspace + owner), login, logout, refresh with
rotation + reuse detection, CSRF, email verify, password reset, invites + accept, member
role changes/removal, workspace switcher; `authenticate/resolveTenant/authorize`; tenant
repositories + Mongoose tenancy plugin + lint restriction; per-user and per-workspace rate
limits; mailer (console in dev/test, SMTP in prod, prod rejects console); audit log.
Acceptance: full flows in UI and E2E; permission matrix enforced and covered by a
table-driven test generated from `ROLE_PERMISSIONS`.
Negative tests: wrong password and unknown email produce an identical response, and the
median timing difference is < 10 ms over 200 samples; refresh token reuse revokes the family (all children rejected); refresh without CSRF
header/with wrong Origin rejected; expired/tampered/`alg:none` JWT rejected; reset token
single-use and expiring; forgot-password does not enumerate; admin cannot grant admin/owner;
last owner cannot leave/demote; admin cannot demote an admin or owner (`canChangeRole`); XT on
every member/invite route; RBAC per route; VAL; RL on login per IP+email and per account
(20 failures / hour across IPs, distributed stuffing); a disabled user is rejected (access
token still valid); a soft-deleted workspace returns 404; a grace-window refresh from a
different UA or network counts as reuse and revokes the family; a refresh after the 90 d
family cap is rejected; CSRF header whose HMAC does not match the refresh cookie's family is
rejected; a demoted/removed member loses access on another instance within ~1 s (system
event); many users behind one NAT IP are not throttled by the per-IP ceiling; the
`TenantGuardPlugin` registry classifies every new table; `kysely-codegen` output matches
`Database` in CI; pre-workspace lookups (API key, channel route key, invite token, membership
list) go through `resolveThenEnterTenant` in a `system-repository.ts`, never ad-hoc
`runAsSystem`; email uniqueness holds for case variants (normalised) and differs for accent
variants.
Gate: Security review (auth + tenancy threat model walk-through) and Backend review.

## Phase 3: Tickets, inbound email, realtime board (Backend core + Frontend)

Scope: tickets/messages collections and repositories; ticket CRUD, assignment, status, tags,
SLA due dates; internal notes; Gmail IMAP polling adapter (plus-addressed route key,
UIDVALIDITY + last-UID checkpoint, 60 s poll job, Gmail SMTP outbound with Brevo fallback;
ARCHITECTURE 7.1); inbound email webhook adapters per ADR-0013 (route-key URL secret +
Postmark basic auth / SendGrid / Mailgun HMAC + token replay cache, authenticated before
parsing, mounted via `rawRoutes`), receipts dedupe, threading, HTML sanitising, attachments (local storage adapter);
outbox `events` + per-workspace `seq` allocated inside the transaction (bounded
`TransientTransactionError` retries); SSE endpoint with Last-Event-ID replay, heartbeats,
caps; change-stream fan-out with `startAfter` resume and close-all on resume failure;
SafeHttpClient (ARCHITECTURE 7.3); Angular ticket board/list/detail with live updates.
Acceptance: email webhook to ticket visible on a second browser in < 1 s; reconnect replays
missed events; list p95 within budget on 10 k tickets seed.
Negative tests: wrong/unknown route key 401 before the body is parsed, wrong basic auth 401,
bad Mailgun signature 401, stale Mailgun timestamp 401, replayed Mailgun token rejected,
duplicate delivery idempotent, oversized payload 413; two concurrent transactions in one
workspace interleaved, replay by `seq` is complete; change-stream resume failure closes
local streams and clients replay without gaps; 6th concurrent SSE stream for a user gets
503; removing a member closes their SSE stream on every instance; multi-tab (7+) SSE works
over HTTP/2; one test per SafeHttpClient blocked range (incl. 0.0.0.0/8, ::, ::/96,
::ffff:0:0/96, 64:ff9b::/96, 2002::/16), proxy env vars ignored; XT for tickets/messages/SSE (B never receives A's events); viewer
cannot reply/update (RBAC); Last-Event-ID beyond retention yields `reset`; SSE without token
401; script tags in inbound HTML neutralised; IMAP: a duplicate Message-ID is ignored, an
unknown plus-key is dropped, a UIDVALIDITY change triggers a safe resync without duplicates,
the app password never appears in logs.
Gate: Backend review + Realtime/load review (SSE soak test 30 min, no leaked listeners).

## Phase 4: Knowledge base + RAG (Backend AI/data)

Scope: KB documents CRUD + ingestion jobs (md/html/text/URL via SafeHttpClient), chunking,
`EmbeddingProvider` with Cloudflare Workers AI (`@cf/baai/bge-small-en-v1.5`, production) and
the transformers.js worker pool (dev/test only; production config rejects it), `kb_chunks`
storage, vector cache (LRU with a 64 MB byte cap in production, incremental per document version, search in a worker thread over a
`SharedArrayBuffer`), hybrid retrieval with RRF, 20k-chunk ingestion block, KB UI (list, upload, status, preview chunks), retrieval debug endpoint (admin).
Acceptance: 1 000-document fixture indexed; retrieval p95 < 50 ms at 20 k chunks; recall@8
baseline recorded for Phase 8; API RSS measured under load and the memory budget
re-baselined against the 512 MB Render container (heap cap 400 MB, RSS < 480 MB).
Negative tests: XT retrieval (A's chunks never returned for B); URL import to private IP
rejected (SSRF); oversize doc 413; unsupported type 400; re-upload same content dedupes;
model mismatch triggers re-embed; agent/viewer cannot write KB (RBAC); ingestion above
20 000 chunks is blocked with a clear error; noisy neighbour: one tenant enqueues thousands of
`kb.embed` jobs and another tenant's interactive jobs still run within budget (per-workspace
caps, round-robin claiming); a worker whose lease was lost cannot complete the job (fencing);
the embedding provider rejects responses whose dimension is not 384; ticket text used as a
retrieval query reaches the Workers AI stub PII-minimised; production config with the local
provider fails at boot.
Gate: AI/data review + Security review of ingestion.

## Phase 5: AI layer, triage, drafts, agent tools, approval (Backend AI + Frontend)

Scope: provider adapters (Groq, Gemini Flash-Lite, Workers AI), chain, breakers, purpose
time budgets (triage 8 s, draft 15 s), cache, quotas, `ai_calls` logging (metadata only);
AI consent and provider settings (`ai_enabled` off by default, consent record,
`allowed_providers` default `['groq']`, Gemini/Workers AI opt-in); PII minimiser (strip
quotes/signatures, mask emails, phones, Luhn card numbers, IBANs, postal codes; re-insert into
drafts); subprocessor register `docs/legal/subprocessors.md`; triage job; draft generation with citations and ground
check; tools (`getOrderStatus` via tenant config, `escalate`, `tagTicket`) proposed as
`agent_actions`; approval UI for drafts (approve/edit/reject) and actions; outbound email
send after approval; AI settings UI; "AI unavailable" UX.
Acceptance: end-to-end with recorded providers in tests; live smoke with real keys manually;
legal review of the subprocessor register before AI is enabled for real tenants; production
uses paid or no-training tiers where offered, terms recorded.
Negative tests: provider timeout/429/5xx falls through the chain; all-down yields
`aiStatus=unavailable` and intake continues; quota exceeded returns `QUOTA_EXCEEDED` and no
provider call; invalid model JSON repaired once then fallback; uncited draft flagged; no
reply or tool executes without approval (direct API call without approval rejected); viewer
cannot approve; tool endpoint SSRF blocked; prompt-injection fixture cannot trigger a tool
execution; XT on drafts/actions/cache; AI disabled for a workspace means zero provider calls
(intake and manual handling continue); a provider not in `allowed_providers` is never called,
even as a fallback when the allowed ones fail; a PII fixture reaches the provider stub masked
and the draft shows real values again; enabling AI records actor, timestamp and consent
version; the daily quota is never exceeded under concurrent calls; prompts never appear in
logs.
Gate: AI safety review + Backend review + UX review of approval flow.

## Phase 6: Outbound webhooks + analytics (Backend integrations + Frontend)

Scope: webhook endpoints CRUD (secret shown once, rotation), event subscription, signed
delivery jobs, retries with backoff + jitter, dead letter + replay UI, auto-disable;
analytics rollups and dashboard (resolution time, AI-handled share, draft accepted vs edited,
CSAT, SLA breaches); CSAT capture link for email.
Acceptance: signature verifiable with a reference receiver script; analytics match a seeded
fixture exactly.
Negative tests: receiver 500 retried with equal-jitter delays within the documented window
(14 attempts, roughly 16 to 32 h); 4xx not retried; 410
disables; private-IP/http (prod) endpoint rejected; replay is idempotent by event id; XT on
endpoints/deliveries/analytics; agent cannot manage webhooks (RBAC); CSAT link single-use;
one test per SafeHttpClient blocked range for endpoint URLs.
Gate: Integrations review + Data correctness review.

## Phase 7: Chat widget (Frontend widget + Backend)

Scope: `apps/widget` (small script injecting an iframe, isolated styles), publishable key +
allowed origins, end-customer session token, conversation create/reply, live updates (SSE
scoped to the conversation), optional tenant HMAC identity verification, CSAT prompt.
Acceptance: widget bundle < 50 kB gzip; works on a third-party test page; a11y keyboard and
screen reader pass.
Negative tests: unlisted origin rejected; customer token cannot read other conversations or
tickets (XT within tenant); spam limits per key+IP (RL); revoked key stops sessions; forged
identity HMAC rejected.
Gate: Security review + Frontend/a11y review.

## Phase 8: Evals in CI (AI quality)

Scope: synthetic labelled dataset (>= 200 tickets, >= 100 RAG questions), eval runner,
metrics, cassette recorder/replayer, thresholds, CI job on PRs, nightly live workflow,
report artifact.
Acceptance: CI fails on a seeded regression; nightly produces per-provider report.
Negative tests: cassette miss fails loudly (no network in PR CI); dataset contains no real
PII (lint check); threshold file required.
Gate: AI quality review.

## Phase 9: Hardening, performance, a11y, DevOps readiness (Security + Perf + DevOps)

Scope: shared Mongo rate-limit store; `ROLE=api|worker|all` split; Prometheus metrics;
container scanning in CI; base images pinned by digest; public `/health` reduced to
`{status}` with version/uptime on an internal endpoint (review L11); revisit ADR-0015
(Angular major upgrade); load tests (k6) against budgets;
Lighthouse/axe gates; Render cold-start and keep-warm tests (10 min ping, Pages proxy 45 s
time-to-headers); memory soak under 480 MB RSS on the 512 MB instance; backup/restore runbooks; Docker images built and compose stack
verified in CI; security headers review; data retention jobs; incident runbook.
Acceptance: all budgets in ARCHITECTURE section 15 met with evidence; zero high/critical
vulnerabilities; a11y WCAG 2.2 AA on core flows.
Negative tests: rate limits hold across two instances; shutdown under load drops no
committed work; chaos (Mongo primary step-down, MySQL restart) recovers with readiness
reflecting state.
Gate: Security sign-off + Performance sign-off + DevOps go-live checklist.
