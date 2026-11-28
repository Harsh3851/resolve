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
Playwright smoke; dev Mongo script; Dockerfiles, compose, CI workflow.
Acceptance: all root scripts green; MySQL integration tests run against `resolve_test`;
`/ready` 200 with both stores up and 503 with either down; E2E smoke passes.
Negative tests: invalid/missing config exits non-zero listing every issue without values;
production rejects http CORS and empty DB password; unknown route 404 envelope; malformed
JSON 400; oversized body 413; unexpected error 500 without message/stack; unlisted CORS
origin gets no CORS headers; per-IP 429; unsafe inbound request id replaced; readiness
timeout reports `down`; wrong MySQL credentials report `down` without leaking the error.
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

Scope: MySQL migrations (`users, workspaces, memberships, invites, refresh_tokens,
email_tokens, api_keys`); sign-up (creates workspace + owner), login, logout, refresh with
rotation + reuse detection, CSRF, email verify, password reset, invites + accept, member
role changes/removal, workspace switcher; `authenticate/resolveTenant/authorize`; tenant
repositories + Mongoose tenancy plugin + lint restriction; per-user and per-workspace rate
limits; mailer (console in dev/test, SMTP in prod, prod rejects console); audit log.
Acceptance: full flows in UI and E2E; permission matrix enforced and covered by a
table-driven test generated from `ROLE_PERMISSIONS`.
Negative tests: wrong password and unknown email produce identical response and similar
timing; refresh token reuse revokes the family (all children rejected); refresh without CSRF
header/with wrong Origin rejected; expired/tampered/`alg:none` JWT rejected; reset token
single-use and expiring; forgot-password does not enumerate; admin cannot grant admin/owner;
last owner cannot leave/demote; XT on every member/invite route; RBAC per route; VAL; RL on
login; unscoped Mongoose query throws.
Gate: Security review (auth + tenancy threat model walk-through) and Backend review.

## Phase 3: Tickets, inbound email, realtime board (Backend core + Frontend)

Scope: tickets/messages collections and repositories; ticket CRUD, assignment, status, tags,
SLA due dates; internal notes; inbound email adapter(s) with signature verification, raw
body, receipts dedupe, threading, HTML sanitising, attachments (local storage adapter);
outbox `events` + per-workspace `seq`; SSE endpoint with Last-Event-ID replay, heartbeats,
caps; change-stream fan-out; Angular ticket board/list/detail with live updates.
Acceptance: email webhook to ticket visible on a second browser in < 1 s; reconnect replays
missed events; list p95 within budget on 10 k tickets seed.
Negative tests: bad signature 401, stale timestamp 401, duplicate delivery idempotent,
oversized payload 413; XT for tickets/messages/SSE (B never receives A's events); viewer
cannot reply/update (RBAC); Last-Event-ID beyond retention yields `reset`; SSE without token
401; script tags in inbound HTML neutralised.
Gate: Backend review + Realtime/load review (SSE soak test 30 min, no leaked listeners).

## Phase 4: Knowledge base + RAG (Backend AI/data)

Scope: KB documents CRUD + ingestion jobs (md/html/text/URL via SafeHttpClient), chunking,
transformers.js embedding worker pool, `kb_chunks` storage, vector cache, hybrid retrieval
with RRF, KB UI (list, upload, status, preview chunks), retrieval debug endpoint (admin).
Acceptance: 1 000-document fixture indexed; retrieval p95 < 50 ms at 20 k chunks; recall@8
baseline recorded for Phase 8.
Negative tests: XT retrieval (A's chunks never returned for B); URL import to private IP
rejected (SSRF); oversize doc 413; unsupported type 400; re-upload same content dedupes;
model mismatch triggers re-embed; agent/viewer cannot write KB (RBAC).
Gate: AI/data review + Security review of ingestion.

## Phase 5: AI layer, triage, drafts, agent tools, approval (Backend AI + Frontend)

Scope: provider adapters (Groq, Gemini Flash-Lite, Workers AI), chain, breakers, timeouts,
cache, quotas, `ai_calls` logging; triage job; draft generation with citations and ground
check; tools (`getOrderStatus` via tenant config, `escalate`, `tagTicket`) proposed as
`agent_actions`; approval UI for drafts (approve/edit/reject) and actions; outbound email
send after approval; AI settings UI; "AI unavailable" UX.
Acceptance: end-to-end with recorded providers in tests; live smoke with real keys manually.
Negative tests: provider timeout/429/5xx falls through the chain; all-down yields
`aiStatus=unavailable` and intake continues; quota exceeded returns `QUOTA_EXCEEDED` and no
provider call; invalid model JSON repaired once then fallback; uncited draft flagged; no
reply or tool executes without approval (direct API call without approval rejected); viewer
cannot approve; tool endpoint SSRF blocked; prompt-injection fixture cannot trigger a tool
execution; XT on drafts/actions/cache.
Gate: AI safety review + Backend review + UX review of approval flow.

## Phase 6: Outbound webhooks + analytics (Backend integrations + Frontend)

Scope: webhook endpoints CRUD (secret shown once, rotation), event subscription, signed
delivery jobs, retries with backoff + jitter, dead letter + replay UI, auto-disable;
analytics rollups and dashboard (resolution time, AI-handled share, draft accepted vs edited,
CSAT, SLA breaches); CSAT capture link for email.
Acceptance: signature verifiable with a reference receiver script; analytics match a seeded
fixture exactly.
Negative tests: receiver 500 retried with increasing jittered delays; 4xx not retried; 410
disables; private-IP/http (prod) endpoint rejected; replay is idempotent by event id; XT on
endpoints/deliveries/analytics; agent cannot manage webhooks (RBAC); CSAT link single-use.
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
dependency + container scanning in CI; secret scanning; load tests (k6) against budgets;
Lighthouse/axe gates; backup/restore runbooks; Docker images built and compose stack
verified in CI; security headers review; data retention jobs; incident runbook.
Acceptance: all budgets in ARCHITECTURE section 15 met with evidence; zero high/critical
vulnerabilities; a11y WCAG 2.2 AA on core flows.
Negative tests: rate limits hold across two instances; shutdown under load drops no
committed work; chaos (Mongo primary step-down, MySQL restart) recovers with readiness
reflecting state.
Gate: Security sign-off + Performance sign-off + DevOps go-live checklist.
