# Progress tracker

Statuses: Not started, In progress, In review, Accepted, Changes requested.
Dates DD-MM-YYYY.

## Attachment display fix (04-12-2026, ADR-0023, branch fix/attachment-display): In review

- Dashboard thumbnails were broken in production: the CSP lacked `img-src blob:`. Fixed and
  guarded (header check, smoke script, e2e with the production `_headers`).
- Files are shown as thumbnails with an accessible viewer, and as file cards or chips with
  download, in the dashboard and the widget; the widget stages a picked file above the composer.
- API: a message may be only files (no more invented `Attached <name>` text; the old caption is
  hidden on display). Previews say "📎 N attachment(s)" and the AI sees `[Sent a file: name]`.
  New visitor route `GET /api/v1/widget/messages/:m/attachments/:id` (own public messages only,
  rate limited). `WidgetMessage.attachments` now carry `id`, `contentType` and `previewable`.
- Host pages that embed the widget should add `blob:` to `img-src` (docs/widget-embed.md);
  without it files show as chips. Agents still cannot attach files to replies.
- Review fixes (04-12-2026): visitor file reads gain a per-prefix daily cap per workspace
  (2 000, a tenth of the workspace's day; 404s stay charged); a trashed conversation lists no
  messages to its visitor (restore brings them back); files merged in from another customer's
  ticket are listed without a download id and refused (new `Message.mergedFromTicketId`, set by
  merges from now on; older merges count as the visitor's own); a body-less mail whose files were
  all left out names them in its text; images over 16 384 px a side or 25 megapixels are not
  stored; the widget loads thumbnails as they near the view, keeps no file bytes, closes the
  viewer with the panel and treats files from an older API as metadata-only chips; the dashboard
  fetches each preview once and names file-only messages in the out-of-date draft note.

## API changes from the Phase 2 review fixes (29-11-2026, all backward compatible)

- `GET /workspaces/:id/invites` and `GET /workspaces/:id/api-keys` accept `?before=<id>&limit=1..100`
  (default 50) and return `nextBefore` (null on the last page); results are newest first. Without
  `before` the first 50 are returned, so clients must page to see more than 50.
- New 429 / 403 cases: invite quotas (429 `RATE_LIMITED`), per-recipient mail cap on invites and
  resend-verification (429), unverified users creating API keys or a second workspace (403
  `EMAIL_NOT_VERIFIED`), more than 10 owned workspaces (409), revoking an invite above one's
  role (403 `ROLE_NOT_ALLOWED`), duplicate session cookies on refresh/logout (400). Login,
  sign-up, reset and invite acceptance can answer 503 `SERVICE_UNAVAILABLE` with `Retry-After`
  when the password-hashing queue is saturated.
- Sign-up still answers 202 at once; the account appears a moment later (background write).
- New config: `MAIL_DAILY_BUDGET`, `MAIL_PRIORITY_RESERVE`; production now requires
  `SMTP_USER`/`SMTP_PASSWORD`, a real `MAIL_FROM` and a consistent `SMTP_SECURE`/`SMTP_PORT`.
- Re-review round (29-11-2026, backward compatible):
  - The 409 for "already owns 10 workspaces" now carries `reason: WORKSPACE_LIMIT_REACHED`
    (new value in `ERROR_REASONS`; `code` stays `CONFLICT`).
  - `AUTH_RATE_LIMIT_SCALE` (TEST ONLY) multiplies every auth route limit; boot fails unless
    `NODE_ENV=test`. E2E can set e.g. `AUTH_RATE_LIMIT_SCALE=50` instead of rotating
    `X-Forwarded-For`.
  - Sign-up writes run in the background: a client that signs in immediately after the 202 may
    briefly get `INVALID_CREDENTIALS`; retry for a second or show "check your email" first.
  - Mail caps are per class (reset, verify, notice); at most one "account exists" notice per
    address per day. A full MySQL pool now answers 503 + `Retry-After` instead of 500.

## Breaking changes for Phase 2 (Phase 0 re-review fixes, 29-11-2026)

- **`runAsSystem` is lint-restricted** to `apps/api/src/infra/**` and files named
  `system-repository.ts` (N4). Today it is imported by `modules/api-keys/service.ts`,
  `modules/workspaces/service.ts`, `modules/workspaces/invites.service.ts` and
  `modules/audit/service.ts`: move those lookups into a `system-repository.ts` next to the service,
  or use `resolveThenEnterTenant(reason, lookup, fn)` from `infra/tenancy/system-lookup.ts`. The
  signature is unchanged (an optional third `{ requestId }` argument was added), and every call is
  now audited. `main.ts` registers the pino auditor; keep that call.
- **Raw-driver lint bans** also cover computed access and destructuring (`m['collection']`,
  `const { collection } = m`, `connection.db`, `connection.client`, `getClient()`). A Kysely handle
  named `db` (`deps.db.selectFrom`) is NOT flagged.
- **Kysely guard**: a CTE named like a registered table now throws (N2).
- **Mongoose plugin**: tenant schemas get `shardKey: { workspaceId: 1 }` and a scoped
  `doc.updateOne()`. Document `save()`/`deleteOne()`/`updateOne()` now work on own documents and
  match nothing for a forged foreign `_id` (`save()` throws `DocumentNotFoundError`) (N3).
  The aggregate guard additionally accepts a scoped first-stage `$vectorSearch`/`$search` (N9).
- **Config**: `MYSQL_SSL_MODE` accepts `verify-identity` (`verify-full` is an alias). `Config.mysql.ssl`
  is now `{ mode: 'verify-identity'; ca: string }` (was `verify-full` + `caPath`). New
  `Config.proxySecret`, `PROXY_SHARED_SECRET` (required in production) and `MYSQL_ALLOW_PLAINTEXT`.
  Production test fixtures need `PROXY_SHARED_SECRET`, `MYSQL_SSL_MODE=verify-identity` and
  `MYSQL_SSL_CA` (already updated in `config.test.ts`).
- **App**: `createApp` mounts `proxyGate` before the rate limiter (`AppDeps.config.proxySecret` is
  optional). In production the API rejects requests without `X-Resolve-Proxy-Secret` (403), and
  `req.ip` comes from `X-Resolve-Client-IP`.
- **Emails (M15 changed for TiDB)**: store emails NORMALISED (trim, NFC, lower-case) in
  `utf8mb4_bin`, not `utf8mb4_0900_as_ci` (TiDB lacks it). Apply this in the identity migration.

| Phase                              | Status                                                                                                                   | Owner                             | Reviewer verdict                                                                                                           | Open issues                                                                                                                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0 Foundation                       | Re-review fixes (N1-N9) landed, awaiting re-review (29-11-2026)                                                          | Architecture + DevOps             | Re-review: CHANGES REQUIRED (narrowed: N1 high; N2, N3, N4, N6 medium), see docs/reviews/phase-0.md                        | Green CI run incl. compose-smoke needs a remote (M17); deferred review items listed below                                                                                                                                                                                |
| 1 Design system + app shell        | Review fixes landed, awaiting re-review (29-11-2026)                                                                     | UI/UX + Frontend                  | APPROVED WITH CONDITIONS (0 critical / 2 high / 10 medium / 15 low); all highs and mediums fixed except M8 (Phase 0 owner) | See docs/reviews/phase-1.md Resolution: M8 (Architecture + DevOps), L10/L11 (Phase 9), L13 glyph size (Phase 3); CSP `unsafe-hashes` removal (Architecture + DevOps); visual baselines Linux/Chromium only; Phase 3 replaces UI ticket-state unions with shared schemas. |
| 2 Auth, tenancy, RBAC              | Backend: review fixes landed, awaiting re-review (29-11-2026); web: review fixes landed (29-11-2026), awaiting re-review | Backend (identity) + Frontend     | Backend review: CHANGES REQUIRED (0/1/9/12), resolution in docs/reviews/phase-2.md                                         | M9 TiDB run (DevOps), L10, L9 purge job, M3 lockout notice, codegen check                                                                                                                                                                                                |
| 3 Tickets, inbound email, realtime | Backend in review (29-11-2026); web board not started                                                                    | Backend (core) + Frontend         | Pending                                                                                                                    | See "Phase 3 backend" below: Gmail credentials, SafeHttpClient, attachment storage, SSE soak test, board UI                                                                                                                                                              |
| 4 Knowledge base + RAG             | Backend in review (29-11-2026); KB web UI not started                                                                    | Backend (AI/data)                 | Pending                                                                                                                    | See "Phase 4 backend" below: Workers AI credentials, URL import (needs SafeHttpClient), KB retry policy on the shared queue, `kb.document.changed` SSE event, KB UI                                                                                                      |
| 5 AI layer, triage, drafts, tools  | Not started                                                                                                              | Backend (AI) + Frontend           | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 6 Outbound webhooks + analytics    | Not started                                                                                                              | Backend (integrations) + Frontend | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 7 Chat widget                      | Not started                                                                                                              | Frontend (widget) + Backend       | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 8 Evals in CI                      | Not started                                                                                                              | AI quality                        | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 9 Hardening, perf, a11y, DevOps    | Not started                                                                                                              | Security + Perf + DevOps          | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |

## Phase 2 backend (29-11-2026)

Delivered (API + `packages/shared` only; the web auth screens are a later step):

- Identity migrations (one DDL each, TiDB-compatible): `workspaces`, `users`, `memberships`,
  `invites`, `refresh_tokens`, `email_tokens`, `api_keys`, `audit_logs` (append-only, MySQL).
- 34 endpoints, all declared in `packages/shared/src/api/contracts.ts`; the router derives guards
  from the contract and `apps/api/openapi.json` is generated from it (`npm run openapi -w @resolve/api`,
  served at `/api/docs` outside production). Auth: signup (always 202), login, refresh (rotation,
  reuse detection, grace sibling, 90 d cap, Origin + family-bound CSRF), logout, logout-all, me,
  email verify + resend, forgot/reset password, change password, sessions list/revoke.
  Workspaces: list, create, get, update (name/slug), delete (Owner, typed slug + password), switch,
  transfer ownership, leave. Members: list, change role, remove. Invites: list, create, revoke,
  preview, accept (signed-in, email must match), accept-new (creates the account, signs in).
  API keys: list, create (secret once), revoke; `Bearer rs_sk_...` on routes marked `bearerOrApiKey`,
  scope-checked. Audit log: list (audit.read).
- argon2id m=19 MiB, t=2, p=1 behind a semaphore of 2 (~38 MiB peak, fits the 512 MB Render
  budget); rehash on login when parameters change.
- Mailer: `outbox` (dev/test JSON lines) and `smtp` (Gmail app password); production refuses
  `outbox`. Cluster-wide cache eviction through the `system_events` Mongo collection.
- Phase 0 final check F3 fixed (`resolveThenEnterTenant` declarative, tenant-scoped callback,
  lint-restricted, real caller audited). F4 is resolved by the committed migrations.

Verification (local, MySQL `resolve_test` + Mongo memory replica set):

| Check                             | Result                                                                    |
| --------------------------------- | ------------------------------------------------------------------------- |
| `eslint apps/api packages/shared` | clean (0 warnings)                                                        |
| typecheck (shared, api)           | OK                                                                        |
| build (shared, api)               | OK                                                                        |
| audit gate                        | passed (argon2, jose, nodemailer 10.4.1 add no production advisories)     |
| tests                             | shared 28; api 312 (unit 115 + integration 197), see the categories below |

API test categories (Phase 2 files): auth flows 21, refresh/CSRF/Origin 12, workspaces/members/
tenancy 17, invites 11, API keys 6, authorisation matrix 93 (15 workspace routes x 4 roles,
cross-tenant member, own/foreign API key, plus leave rules, contract coverage and an anonymous 401
sweep), rate limits + lockout + NAT + timing 6, DB failure 1, system lookup (F3) 3,
contracts/OpenAPI drift 4, identity primitives 15, config +2; the rest are Phase 0 suites.
One full run showed a single non-reproduced failure in the NAT rate-limit test's fixture
(`createUser` got no workspace from `/auth/me`); six reruns passed and the helper now reports the
status and body if it recurs.

Phase 2 open items (after the security review fixes, 29-11-2026):

| Item                                                                                                                                                                                                                                                    | Owner                         | Target                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | --------------------- |
| M9: run the identity migrations and the integration suite against TiDB Cloud Starter; record version, `tidb_txn_mode`, `tidb_constraint_check_in_place_pessimistic` (duplicate-key timing matters for the sign-up race and slug retry)                  | DevOps                        | Before deploy         |
| M6 production step: app DB user with only INSERT/SELECT on `audit_logs`, retention under a separate user (ARCHITECTURE 3.1)                                                                                                                             | DevOps                        | Before deploy         |
| Mail is sent in-process without retries (invite failures return 503 and revoke the invite; sign-up/forgot failures are logged). Move to durable `mail.send` jobs                                                                                        | Backend (core)                | 3                     |
| L9: purge revoked/expired `refresh_tokens` and used `email_tokens` older than 7 d                                                                                                                                                                       | Backend (core)                | 3 (job runner)        |
| L10: reduced member projection (no email) for API-key principals; needs a shared-schema change agreed with the web team                                                                                                                                 | Backend (identity) + Frontend | 2 (web)               |
| M3 follow-up: notify the account owner when the account bucket saturates                                                                                                                                                                                | Backend (identity)            | 5                     |
| express-rate-limit stores are per process (Phase 9 shared store); the durable quotas (mail, invites, known networks) are already shared                                                                                                                 | Security + DevOps             | 9                     |
| `kysely-codegen` drift check vs `Database` (L6/L12b)                                                                                                                                                                                                    | Backend (identity)            | 2 (CI)                |
| Web auth screens + E2E full flows                                                                                                                                                                                                                       | Frontend                      | 2 (web)               |
| Phase 3 migration keys `202611291100_*`/`1101_*` sort BEFORE the committed identity keys `202611291400_*`/`1800_*`/`1801_*`; Kysely refuses them on any DB that already ran the identity migrations. Rename them after `202611291801` before committing | Backend (core)                | Before Phase 3 merge  |
| `ticket_reply` (Phase 3) goes through `GuardedMailer` with its own per-recipient bucket (3/h, 10/day) and the notice sub-budget; agree the right limits for customer conversations                                                                      | Backend (core)                | 3                     |
| RL3 (a, b) accepted: a new network can still be locked by sprayed failures (no step-up challenge), and an attacker inside the owner's /24 or /56 is exempt from the account bucket (per IP+email still applies)                                         | Security                      | 9 (step-up challenge) |
| RL6 (a) accepted: the 10-owned-workspace cap is soft under concurrency                                                                                                                                                                                  | Backend (identity)            | -                     |

## Phase 0 verification log (28-11-2026)

Recorded after local verification; see the Phase 0 section of docs/PLAN.md for criteria.

| Check                 | Command                                                    | Result                                                                                                                       |
| --------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Install               | `npm install`                                              | OK (Node 22.15.1, npm 10.9.2)                                                                                                |
| Format                | `npm run format:check`                                     | OK                                                                                                                           |
| Lint                  | `npm run lint`                                             | OK, 0 warnings                                                                                                               |
| Typecheck             | `npm run typecheck`                                        | OK (shared, api, web, e2e)                                                                                                   |
| Unit + integration    | `npm test`                                                 | shared 14/14, api 44/44 (34 unit + 10 integration against real MySQL `resolve_test` and a Mongo memory replica set), web 4/4 |
| Build                 | `npm run build`                                            | OK; web initial 270 kB raw / 76 kB transfer                                                                                  |
| Migrations            | `npm run db:migrate -- latest` / `status`                  | OK against `resolve` (registry empty; Phase 2 adds tables)                                                                   |
| Runtime               | `node apps/api/dist/main.js`, `/health`, `/ready`, SIGTERM | 200 / 200 (mysql up, mongo up) / clean exit 0                                                                                |
| Dev stack             | `npm run dev`                                              | mongo + api + web up, `/ready` 200, web proxy to API OK, clean Ctrl-C                                                        |
| E2E                   | `npm run e2e`                                              | 2/2 (Playwright starts mongo, api, web itself)                                                                               |
| Docker / compose / CI | not runnable locally                                       | Pending first CI run                                                                                                         |

## Phase 0 review fix round (28-11-2026)

Verification after the fixes (local; Docker and CI still not runnable here):

| Check                | Command                                                                 | Result                                                                                                                                                                |
| -------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Format               | `prettier --check` on all changed files                                 | OK                                                                                                                                                                    |
| Lint                 | `npm run lint`                                                          | API, shared, e2e, scripts, nginx check: clean. 16 errors remain, all in the Phase 1 UI team's uncommitted web spec files (pre-existing rules, none from the new bans) |
| Typecheck            | `npm run typecheck`                                                     | OK (shared, api, web incl. Phase 1 WIP, e2e)                                                                                                                          |
| Tests                | `npm test`                                                              | shared 20/20, api 95/95 (71 unit + 24 integration on real MySQL `resolve_test` + Mongo memory replica set), web 48/48                                                 |
| Build                | `npm run build`                                                         | OK                                                                                                                                                                    |
| Audit gate           | `node scripts/audit-gate.mjs`                                           | 7 high production advisories (Angular 19), 7 excepted with expiry 28-02-2027; full tree 0 critical                                                                    |
| nginx headers        | `node scripts/check-nginx.mjs`                                          | OK (fails on the pre-fix config)                                                                                                                                      |
| CSP + Trusted Types  | production build served with the snippet's headers in headless Chromium | styles applied (`media=all`); only report is zod's caught `new Function("")` probe                                                                                    |
| E2E                  | `playwright test tests/smoke.spec.ts tests/security-headers.spec.ts`    | smoke 2/2; header suite runs only against nginx (`E2E_EXTERNAL=1`, CI) and passed against a local header-emulating server                                             |
| Migrations / runtime | `npm run db:migrate -- latest`, built API `/ready`, SIGTERM             | OK / 200 / clean exit                                                                                                                                                 |

Deferred review items (owner, target phase):

| ID  | Item                                                                                                         | Owner                       | Target                    |
| --- | ------------------------------------------------------------------------------------------------------------ | --------------------------- | ------------------------- |
| M17 | Green CI run including the `compose-smoke` job (needs a remote)                                              | Architecture + DevOps       | Before Phase 0 acceptance |
| H5  | Implement PII minimisation, per-workspace consent/provider settings, subprocessor register; legal review     | Backend (AI)                | 5                         |
| M8  | Implement refresh grace siblings, `family_created_at`, `__Secure-`/`__Host-` cookies, family-bound CSRF HMAC | Backend (identity)          | 2                         |
| M10 | Implement inbound adapters with per-channel URL secret / basic auth / Mailgun HMAC                           | Backend (core)              | 3                         |
| M11 | Implement in-transaction `seq`, change-stream resume, interleaving test, per-workspace load test             | Backend (core)              | 3                         |
| M12 | Cross-instance cache eviction via system events; deleted-workspace / disabled-user checks                    | Backend (identity)          | 2                         |
| M13 | Job queue fairness caps, fencing, indexes, noisy-neighbour test                                              | Backend (AI/data)           | 3-4                       |
| M14 | LRU byte cap, argon2 semaphore, worker-thread search; re-baseline memory budget                              | Backend (AI/data) + Perf    | 2 (argon2), 4             |
| M15 | Apply ascii_bin ids, normalised `utf8mb4_bin` emails (TiDB-portable), `BINARY(32)` hashes in migrations      | Backend (identity)          | 2                         |
| M4  | Per-user and per-workspace rate limits; many-users-behind-one-NAT-IP test                                    | Backend (identity)          | 2                         |
| N1  | TiDB compatibility spike (collations, FKs, `FOR UPDATE`, upserts, Kysely migrator)                           | DevOps + Backend (identity) | Phase 2 start             |
| N1  | Header/CSP E2E (`E2E_EXTERNAL=1`) against the Cloudflare Pages preview, proxy + SSE smoke                    | Architecture + DevOps       | First staging deploy      |
| N1  | Workers AI embedding provider (384 dims) and PII-minimised query embedding                                   | Backend (AI/data)           | 4                         |
| N1  | Gmail IMAP inbound adapter (UIDVALIDITY/UID checkpoint, Message-ID dedupe)                                   | Backend (core)              | 3                         |
| L6  | CI check comparing kysely-codegen output with `Database`                                                     | Backend (identity)          | 2                         |
| L8  | Digest-pinned base images, no npm in runtime image, copy workspace node_modules, web `--ignore-scripts`      | DevOps                      | 9                         |
| L9  | Dependabot/Renovate for action SHAs and images                                                               | DevOps                      | 9                         |
| L10 | TLS + HTTP/2 dev profile; multi-tab SSE test                                                                 | DevOps / Backend (core)     | 3, 9                      |
| L11 | Public `/health` without version/uptime (coordinate the shared schema with the Phase 1 UI)                   | Backend + UI                | 9                         |
| L14 | SafeHttpClient with pinned-IP lookup and full special-purpose range coverage                                 | Backend (core/integrations) | 3, 5, 6                   |

## Phase 1 verification log (28-11-2026)

Design system, tokens and app shell per docs/DESIGN.md. Phase 0 follow-ups for the web app are
closed: zod runs jitless (set in `src/zod-runtime.ts` before zod loads, so zod stays out of the
initial bundle) and the WIP spec lint errors are fixed.

| Check               | Command                                                     | Result                                                                                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint                | `npm run lint`                                              | OK, 0 warnings                                                                                                                                                                                                                   |
| Typecheck           | `npm run typecheck`                                         | OK                                                                                                                                                                                                                               |
| Unit                | `npm test`                                                  | web 48/48 (theme, palette ranking + keyboard, toast timers, form controls, tabs, shell state, SSE parser/client, errors)                                                                                                         |
| Build               | `npm run build`                                             | OK; web initial 363 kB raw / 99 kB transfer (budget warn 400 kB); every feature lazy; design-system gallery not in prod                                                                                                          |
| E2E                 | `npm run e2e`                                               | 48 passed: shell, collapse, 360/375 px no-scroll, drawer focus, theme persistence, ⌘K, keyboard-only, offline, 5xx envelope, 502, reduced motion, auth shells, axe (14 routes x 2 themes + palette + drawer), 8 visual baselines |
| CSP + Trusted Types | prod build served with `deploy/nginx/security-headers.conf` | 0 violations, 0 console errors on /inbox, /settings, /login, 404 and the palette                                                                                                                                                 |
| Screenshots         | `DOCS_SCREENSHOTS=1 npm run e2e -- docs-screenshots`        | docs/screenshots/phase-1 (light + dark, 1440 + 375)                                                                                                                                                                              |

## Phase 1 review fix round (29-11-2026)

Fixes for docs/reviews/phase-1.md (H1, H2, M1 to M7, M9, M10 and most lows); the Resolution
section there maps each finding to its change and test.

| Check            | Command                                                     | Result                                                                                                                                                                                                   |
| ---------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint / typecheck | `npm run lint`, `npm run typecheck`                         | OK                                                                                                                                                                                                       |
| Unit (web)       | `npm test -w @resolve/web`                                  | 63/63 (new: shortcut preference, button loading focus, callout announcer, palette Tab, SSE 401 terminal / reset / watchdog / content type / sharing, toast eviction, theme cross-tab, api-status cancel) |
| Unit (others)    | `npm test`                                                  | shared 28/28; api has 4 failures in uncommitted Phase 2 backend work (not Phase 1 files)                                                                                                                 |
| Build            | `npm run build`                                             | OK; web initial 365 kB raw / 100 kB transfer; no inlined critical CSS                                                                                                                                    |
| Prod CSP + flash | prod build served with `deploy/nginx/security-headers.conf` | 0 CSP violations, 0 console errors (all routes, palette, menu, tooltip); stored dark theme with CSS delayed 1.5 s paints dark, never light                                                               |
| E2E              | `npm run e2e`                                               | 55 passed, 22 skipped (opt-in screenshots, nginx-only headers); new review-fixes.spec.ts and extra axe passes; visual baselines refreshed                                                                |

## Phase 2 web (29-11-2026)

Delivered in `apps/web` (details and interview notes in docs/LEARNING.md, "Phase 2: What & why"):

- Sign-up (always 202: neutral "check your email"), sign-in with return URL, sign-out, sign-out
  everywhere, email verification from `#token=` links (token stripped from the URL), resend,
  forgot/reset password, change password, signed-in devices with revoke.
- Session: access token in memory only (`SessionTokens`), refresh via the httpOnly cookie plus the
  CSRF double-submit header, single-flight refresh on 401 shared by concurrent requests with one
  retry, proactive refresh before expiry, restore on reload, sign-out on refresh failure, other
  tabs signed out through `BroadcastChannel`.
- Guards: auth (with return URL and "no workspace" redirect), guest, workspace permission
  (`ROLE_PERMISSIONS` from shared) and verified email, loaded lazily to keep zod out of the
  initial bundle.
- Workspaces: switcher with real data and create, workspace profile (read-only below admin),
  members (role changes and removal limited by `canChangeRole`/`canRemoveMember`, self and last
  owner locked), invitations (create, revoke, accept for existing and new users), transfer
  ownership, leave (last owner blocked), delete (typed slug + password), API keys (secret shown
  once with copy, revoke), audit log (filter, cursor paging), "no access" page explaining the
  required role.
- Errors: `code` + `reason` mapped to precise messages (`REASON_MESSAGES`), `Retry-After` for rate
  limits, validation `details` placed on the matching fields.
- Phase 2 review API changes handled: invite and API key lists page with `nextBefore` ("Show
  older"), revoke is hidden for invites above the caller's role, unverified users see why API keys
  and a second workspace are unavailable (403 `EMAIL_NOT_VERIFIED`), the 10-owned-workspaces 409
  has its own message, 429/503 show when to retry (`Retry-After`).
- E2E now starts its own API (3210, migrations first, MySQL `resolve_test_web`, private Mongo on
  27218 with `.data/mongo-e2e-web`, outbox mail, `TRUST_PROXY=true` with a per-test
  `X-Forwarded-For`) and web dev server (4210; `proxy.conf.mjs` replaces `proxy.conf.json` and
  reads `API_PROXY_TARGET`).

| Check      | Command                                             | Result                                                                                                                           |
| ---------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Lint       | `eslint apps/web e2e`                               | clean (repo-wide `npm run lint` currently fails only in uncommitted Phase 3/4 apps/api files)                                    |
| Typecheck  | `npm run typecheck -w @resolve/web -w @resolve/e2e` | OK                                                                                                                               |
| Unit (web) | `npm test -w @resolve/web`                          | 77/77 (interceptor single-flight + retry + CSRF + public routes, AuthService restore/login/logout, guards, reason/field mapping) |
| Build      | `npm run build -w @resolve/web`                     | initial 370 kB raw / 102 kB transfer (budget warn 400 kB)                                                                        |
| CSP        | prod build + nginx CSP + real API                   | sign-up, sign-in and every settings page: 0 CSP/Trusted Types violations, 0 console errors                                       |
| E2E        | `npm run e2e`                                       | 91 passed, 38 skipped (opt-in screenshots, nginx-only headers) on `resolve_test_web` + private Mongo                             |

Backend requests (not done here, apps/api is owned by the backend teams):

- An env switch to scale the auth rate limits for E2E (today e2e relies on per-test `X-Forwarded-For` with `TRUST_PROXY=true`).

## Phase 2 web review fix round (29-11-2026)

Fixes for docs/reviews/phase-2-web.md (CHANGES REQUIRED, 0/2/9/7); its Resolution section maps
each finding to a change and a test. Highlights: transient refresh failures (network, 5xx, 429,
e.g. a cold-starting Render instance) no longer sign anyone out, they reconnect with backoff and
a visible "Reconnecting" state; member roles change only through an explicit "Save role" with
confirmation for demotions and owner changes; failed sign-outs are finished on the next load;
tokens never reach `returnUrl`; route changes move focus and announce.

| Check            | Command                                         | Result                                                                                                                          |
| ---------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Lint / typecheck | `eslint apps/web e2e`, typecheck web + e2e      | clean / OK                                                                                                                      |
| Unit (web)       | `npm test -w @resolve/web`                      | 107/107 (adds transient refresh, logout pending, confirm guard, fragment router state, 20-case `ROLE_PERMISSIONS` guard matrix) |
| Build            | `npm run build -w @resolve/web`                 | initial 374 kB raw / 104 kB transfer (warn 400 kB)                                                                              |
| E2E              | `npm run e2e` (`resolve_test_web`, Mongo 27218) | 99 passed, 38 skipped (opt-in screenshots, nginx-only headers)                                                                  |

Open (owner, phase): L1 confirm API validation messages are user-safe copy (Backend identity, 2) or map issue codes
(Frontend, 9); L7 split the long owner/invitee scenario and drop screenshot sleeps (Frontend, 9); M7 live role refresh via
the SSE `membership.changed` event (Frontend + Backend core, 3).

## Phase 4 backend (29-11-2026)

Delivered (API + `packages/shared`; the KB web UI is a later step):

- Contracts: `packages/shared/src/kb/kb.schemas.ts` and `packages/shared/src/api/knowledge.ts`
  (20 routes, tag `kb`, spread into `CONTRACTS`; `ApiContract.upload` documents multipart routes
  in OpenAPI). New error reasons `VERSION_CONFLICT`, `KB_LIMIT_REACHED`, `UNSUPPORTED_FILE_TYPE`,
  `FILE_CONTENT_MISMATCH`, `FILE_UNREADABLE`, `COLLECTION_NOT_EMPTY`; audit actions `kb.*`.
- Collections, articles and uploads (md/txt/html/pdf, 2 MiB, extension + declared type + magic
  bytes + UTF-8 checks, sanitised to markdown text, PDF in a capped worker with an inflate
  budget), versions (20 kept), publish/unpublish, visibility internal/public, tags,
  content-hash dedupe, optimistic concurrency (`version`, 409 `VERSION_CONFLICT`), delete
  cascade (versions + chunks), per-document ingestion status and chunk preview, re-index
  (document) and backfill/re-embed (`POST /kb/reindex`, `stale` or `all`), status, search and
  an admin retrieval debugger. Drafts are visible to `kb.write` holders only.
- Ingestion: outbox transaction (document + version + `kb.ingest` job), heading-aware chunking
  (350 tokens incl. context, 15 % overlap), hash-based vector reuse, idempotent per
  (document, version), lease-fenced flip, superseded/deleted runs clean up, retries then
  `failed` with a readable error (dead letter replayable by re-index), 20 000-chunk workspace
  budget enforced at create (409) and at ingestion (permanent failure).
- Embeddings: `WorkersAiEmbeddings` (REST, CLS pooling, batching, pacer, timeout, circuit
  breaker, 429 Retry-After), `LocalEmbeddings` (transformers.js in a worker thread, pinned
  revision, SHA-256-verified files, `npm run models:fetch -w @resolve/api`), dimension/model
  guard on every response and before storage, model id stored per chunk, fallback only between
  providers of the same model. Production rejects `EMBEDDINGS_PROVIDER=local|auto` and
  `EMBEDDINGS_FALLBACK=local` at boot; without Cloudflare credentials it starts and fails per
  document with "not configured" (search degrades to text-only).
- Retrieval: per-workspace `Float32Array` matrix on a `SharedArrayBuffer`, searched in a
  worker thread, byte-capped LRU (64 MiB), incremental refresh via `kb_state.generation`;
  Mongo `$text` in parallel; weighted RRF (text 0.3); cosine floor 0.60; one passage per
  document; citations. `KbSearchService.retrieveForTicket` (PII-minimised query) for Phase 5.
- Jobs: `infra/jobs/runner.ts` (lease heartbeat, fencing, interactive reserve, shutdown
  release; queue bookkeeping in an audited system scope) runs on the queue in
  `infra/jobs/queue.ts` (co-owned with Phase 3). `compose.ts` gives KB the ticketing queue and
  runner, so one runner per process claims every job type.
- `infra/privacy/pii.ts` (quotes/signatures stripped; emails, Luhn cards, mod-97 IBANs, phones,
  postcodes masked) and `infra/resilience/{backoff,circuit-breaker}.ts` are shared helpers.
- Eval: `apps/api/evals/retrieval` (24 support articles, 47 answerable + 6 unanswerable queries,
  `npm run eval:retrieval -w @resolve/api`, baseline in `baseline.json`). Load test:
  `npm run perf:kb -w @resolve/api` (1 000 documents / 20 000 chunks).

Verification (local; integration on MySQL `resolve_test_kb` + private Mongo memory replica set):

| Check                                                                | Result                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| eslint (KB, runner, helpers, evals, tests) / typecheck (shared, api) | clean / OK                                                                                                                                                                                                                                                                                                                             |
| Unit tests (KB)                                                      | 79: chunker (incl. real-tokenizer bound), ingest/sanitise/PDF bomb, embeddings (Workers AI stub: batching, 429, 401/403, 5xx, timeout, bad JSON, 383 dims, breaker), PII, vector index (exact top-k, mask, incremental refresh, LRU, 20 000-chunk sizing), fusion; timing/memory run in `npm run perf:kb` (thresholds, exits non-zero) |
| Integration tests (KB)                                               | 186: CRUD/ingestion/search/versions/re-index idempotency/concurrency/delete cascade 17; isolation + uploads 16; failures/fencing/budget/model mismatch/PII/noisy neighbour 11; authorisation matrix 142                                                                                                                                |
| Retrieval baseline (hybrid)                                          | recall@1 0.926, @3 1.0, @5 1.0, @8 1.0, MRR 0.989 (vector only MRR 0.989, text only 0.894)                                                                                                                                                                                                                                             |
| Vector memory at 20 000 chunks                                       | 29.3 MiB matrix (31.6 MiB accounted)                                                                                                                                                                                                                                                                                                   |
| `perf:kb` (load average 13 on 4 cores)                               | sequential hybrid p50 77 ms / p95 250 ms (vector 80, `$text` 202); RSS peak 245 MiB, 212 MiB steady                                                                                                                                                                                                                                    |

Memory re-baseline (ADR-0011/0016): with no model in process the KB adds about 30 MiB per
cached workspace plus a transient copy of the Mongo buffers during a cold load (about +75 MiB
RSS for a full 20 000-chunk workspace); the 64 MiB LRU cap keeps the steady state inside the
480 MiB RSS target. The 50 ms retrieval p95 was met in the vector benchmark (`evals/perf/vector-index.ts`) when the machine was
not saturated; the shared laptop ran other teams' suites (load 8-13), so Phase 9 re-measures on
Render.

Phase 4 open items:

| Item                                                                                                                                                                                                                        | Owner                       | Target         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | -------------- |
| Create `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` (Workers AI: Read + Edit) in Render; verify one live embedding returns 384 dims                                                                                     | DevOps + Harsh              | Before staging |
| URL import (deferred): needs Phase 3 SafeHttpClient (allowlist, pinned DNS, timeouts, size cap)                                                                                                                             | Backend (AI/data)           | 5              |
| Register `kb.ingest` retry policy `{ baseMs: 5 000, capMs: 300 000 }` (`KB_INGEST_RETRY`) in the shared queue in `modules/tickets/compose.ts` (today it uses the 30 s / 6 h default)                                        | Backend (core)              | 3              |
| Add `kb.document.changed` to the SSE catalogue and pass an outbox sink to `composeKb` (`KbEventSink`; today a debug-log sink)                                                                                               | Backend (core) + AI/data    | 3/4            |
| Runner polls through `runAsSystem`, which the pino auditor logs at info on every poll; mark the jobs schema as a system schema in the tenancy plugin (it has a `workspaceId` path) or log job-runner scope entries at debug | Architecture (guard owners) | 9              |
| `$text` dominates search latency at 20 000 chunks; consider Atlas Search or a smaller lexical candidate set                                                                                                                 | Backend (AI/data) + Perf    | 9              |
| Cold cache load copies Mongo buffers then the matrix (transient 2x); stream into a pre-sized matrix                                                                                                                         | Backend (AI/data)           | 9              |
| KB UI (list, upload, status, preview chunks, debugger)                                                                                                                                                                      | Frontend                    | 4 (web)        |

## Phase 3 backend (29-11-2026)

Delivered (API + `packages/shared` only; the ticket board UI is the Phase 3 web step):

- Contracts: `packages/shared/src/api/tickets.ts`, `ticket-contracts.ts` (18 workspace routes +
  the inbound webhook), `sse-events.ts` (event catalogue, per-event permissions, incl.
  `kb.document.changed` for Phase 4). `ApiContract` gained `put`, `stream` and `rawBody`.
- Mongo: `tickets`, `messages`, `customers`, `events` (per-workspace seq, 24 h TTL),
  `inbound_receipts`, `inbound_webhook_tokens`, `imap_checkpoints`, `counters`, `jobs`; indexes
  ensured explicitly at start (production runs with autoIndex off). MySQL: `channels`,
  `sla_policies` (migrations `202611291900`/`1901`, after Phase 2's).
- Ticket API: list (filters, full-text search, 4 sorts, cursor pages), get with thread, create
  (member or API key), reply (queued email), internal note, assign, update status/priority/tags/
  category, merge, bulk (status/priority/assign/tags), retry a dead-lettered reply; SLA policy CRUD;
  email channels (create, rotate secrets, delete). Every mutation is audited (MySQL changes in the
  same transaction, Mongo changes through an outbox `audit.record` job) and emits an SSE event.
- Transactional outbox with in-transaction seq, per-workspace local serialisation and bounded
  conflict retries; shared Mongo job queue (`infra/jobs/queue.ts`, used with Phase 4's runner):
  fair claiming, fencing, equal-jitter retries, dead letter, keyed replay; KB ingestion shares it
  (`kb.ingest` retry policy 5 s / 5 min registered).
- Inbound: Gmail IMAP adapter (read-only EXAMINE, UIDVALIDITY + last-UID checkpoint, recurring
  per-slot poll job, Gmail dot-insensitive plus-address routing, reply-token threading, 15 MB cap)
  and Postmark/SendGrid/Mailgun webhooks (route key + basic auth before the body, Mailgun HMAC +
  5 min window + token replay cache, 10 MB cap); allowlist HTML sanitising; bounce, auto-reply,
  loop and flood filtering; Message-ID idempotency.
- Outbound: `mail.send` jobs with Message-ID/In-Reply-To/References and a plus-addressed Reply-To;
  optional Brevo SMTP fallback; ticket replies get their own per-recipient caps in the Phase 2 mail
  guard (`MAIL_REPLY_PER_RECIPIENT_HOUR` 20, `_DAY` 60) inside the daily budget and its reserve.
- SSE: replay by Last-Event-ID, `ready`/`reset` frames, heartbeats, per-event role filter,
  per-user/workspace/instance caps, slow-consumer cut-off, token-expiry and revocation closes on
  every instance, gap-safe change-stream resume, drain on shutdown.
- `runAsSystem(..., { routine: true })`: queue polling is still audited but logged at debug.

Verification (local, MySQL `resolve_test_tickets` + Mongo memory replica sets):

| Check            | Result                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| lint / typecheck | clean (Phase 3 files, shared, compose/config) / OK                                                                                         |
| Phase 3 tests    | 178: unit 11; integration tickets 12, authz matrix 120, SLA + channels 7, webhooks 7, IMAP 7, SSE 10, job queue 3, 10 k list performance 1 |
| Full API suite   | 801 passed, 2 skipped; 7 `kb-ingestion` failures on one loaded run (timing), 11/11 on rerun                                                |
| List performance | p95 < 250 ms on a 10 000-ticket workspace (board, filters, search, deep pages)                                                             |

Phase 3 open items:

| Item                                                                                                                                                                                                                      | Owner                   | Target         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------------- |
| Enable Gmail: `IMAP_ENABLED=true`, `IMAP_USER`/`IMAP_PASSWORD` (app password), `MAIL_TRANSPORT=smtp`, `SMTP_USER`/`SMTP_PASSWORD`, `MAIL_FROM`; `.env.example` and `render.yaml` still list none of the Phase 3 variables | DevOps                  | Before staging |
| SafeHttpClient (ARCHITECTURE 7.3) not built: Phase 3 makes no tenant-directed HTTP calls; Phase 4 URL import and Phase 5/6 need it                                                                                        | Backend (integrations)  | 5/6            |
| Attachment content storage + download (metadata only today; needs an object store, Render disk is ephemeral)                                                                                                              | Backend (core) + DevOps | 7/9            |
| Optional per-provider source-IP allowlist for webhooks                                                                                                                                                                    | Backend (core)          | 9              |
| Durable `mail.send` for sign-up/forgot mail (still in-process); mail bodies carry tokens, so payload scrubbing is needed                                                                                                  | Backend (identity)      | 9              |
| 30 min SSE soak test (Realtime review gate), HTTP/2 multi-tab test through the Pages proxy                                                                                                                                | Backend (core) + DevOps | Gate / staging |
| Ticket board/list/detail UI with live updates                                                                                                                                                                             | Frontend                | 3 (web)        |

### Phase 3 backend follow-up (30-11-2026)

- Customer replies own a slice of the daily mail budget: invites/notices are capped at
  `MAIL_DAILY_BUDGET - MAIL_PRIORITY_RESERVE - MAIL_REPLY_RESERVE` (defaults 400 - 100 - 150),
  replies may use the whole non-priority budget, at most `MAIL_REPLY_PER_WORKSPACE_DAY` (100) per
  workspace and 20/h, 60/day per customer. Unit-tested in `test/unit/ticketing.test.ts`.
- Already in the Phase 3 commits: migrations renamed to `202611291900`/`1901` (after Phase 2's
  `1801`), `kb.ingest` retry policy on the shared queue, `kb.document.changed` wired to Phase 4's
  `KbEventSink`, KB sharing the ticketing queue/runner, `runAsSystem(..., { routine: true })` for
  queue polling (debug-level audit).

## Phase 2 web final-check fix N1 (30-11-2026, Frontend)

- Signing out during an outage now ends the reconnect loop at once: `SessionTokens.reset()` cancels
  the retry timer and resolves waiters with `null`, and a refresh that settles after sign-out is
  discarded (generation/epoch checks), so no token or proactive timer is revived.
- A pending server sign-out (`rs.logoutPending`) is retried with backoff and on the browser `online`
  event until it succeeds; a regression e2e covers outage, sign-out and the server coming back.
- Hardening: a 400/403 from refresh ends the session only when it is the API error envelope with a
  session reason (`SESSION_REVOKED`, `CSRF_FAILED`, `ORIGIN_NOT_ALLOWED`); anything else is transient.
- Note for Backend: renaming `202611291100/1101` to `1900/1901` breaks any schema that had already run
  the old names (`resolve_test_web` was recreated for this run); other copied schemas need the same.

## Phase 2 final-check fixes (30-11-2026)

- FC-M1: verification mail for accounts younger than 24 h (sign-up, or a resend for it) is budgeted
  in its own slice (`newAccountVerifyHour` 30, `newAccountVerifyDay` 100) inside the non-priority
  budget, so it can never take the reset reserve. Sign-up is also limited per IPv4 /24 or IPv6 /56
  (40/h) and platform-wide (300/h), on top of 20/h per address. API change for the web team: a
  new-account resend can now answer 503 `EMAIL_DELIVERY_FAILED` when that slice is used up.
- FC-L1: a 503 after the password was checked (for example at the failed-login audit write) counts
  toward the login lockout buckets; only overload before the check is exempt.
- RL5 follow-up: when a password reset revokes API keys, each workspace owner gets a
  `security_notice` mail naming the workspace and the number of revoked keys.
- Open (Security, Phase 9): a proof-of-work or CAPTCHA step once the new-account slice passes 50 %,
  and alerting on the `mail refused: daily send budget exhausted` error log.

## Phase 4 review fix round (30-11-2026, Backend AI/data)

Fixes for docs/reviews/phase-4.md (2 Critical, 4 High, 8 Medium, lows); the Resolution section
there maps each finding to its change and test. Summary:

- C1 PDF bomb: extraction runs in a sandboxed child process (no secrets, heap cap, RSS watchdog,
  deadline), one at a time; a pre-scan refuses filter chains and non-Flate decode filters and
  budgets every inflate. The reviewer's 2 KB double-Flate PDF is refused before pdf.js runs.
- C2/H1: markdown is sanitised on a CommonMark AST (micromark/mdast) in a worker with an 8 s
  deadline, a linear guard against degenerate markup, a queue cap and a per-workspace limit;
  raw HTML dropped, URL schemes allowlisted after entity decoding; `bodyHtml` (sanitised render)
  added to KB documents (shared schema, additive).
- H2 vector cache keyed by model + per-document flip counter; H3 linear chunker split; H4 bounded
  PII patterns and input caps; M1 a failed flip never deletes live chunks; M2 lease fenced inside
  the flip transaction; M6 floor semantics; M7 per-workspace daily embedding quota (shown in
  `/kb/status`); M8 PDF and upload concurrency caps; M4 streaming cold loads with buffer reuse.
- Found during the round: the job runner's pump inherited the enqueuing request's tenant scope
  (AsyncLocalStorage); now detached.
- Eval rebuilt with a tune/test split (36 docs, 65 answerable with section labels, 32
  unanswerable incl. 21 hard negatives). Chosen on tune: text weight 0.1, no query instruction,
  floor 0.70 (code defaults updated, provisional until Phase 8). Held-out test: hybrid R@1
  0.891, R@3 0.969, MRR 0.961 (95 % CI 0.906-1), passage hit@1 0.656; vector-only MRR 0.961;
  floor keeps recall@8 0.938 and rejects 12/16 unanswerable (5/8 hard).

`npm run perf:kb` (30-11-2026, shared laptop, load average 8-40 on 4 cores, so noisy):

| Measurement                                           | Result                                                                                                                                                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Adversarial inputs (500 000 chars)                    | normaliseText <= 7 ms, htmlToMarkdown <= 57 ms, chunker 1 000 000 chars 0.24-0.71 s, PII 100 000 chars 54 ms; degenerate markup refused before parsing; event-loop max lag while the sanitiser works 31 ms                                 |
| Vector scan, 20 000 chunks                            | matrix 29.3 MiB (31.6 accounted); worker p95 within 2x the same-thread scan                                                                                                                                                                |
| Hybrid search, 1 000 docs / 20 000 chunks, sequential | p50 63 ms, p95 190 ms (vector 93 ms, `$text` 188 ms)                                                                                                                                                                                       |
| 8 concurrent clients                                  | 18 searches/s, p95 605 ms                                                                                                                                                                                                                  |
| Bottleneck                                            | Mongo `$text`: it scores every matching chunk before the limit. Applied: concurrent with the vector half, 500 ms `maxTimeMS`, minimal projection, small candidate pool. Next: Atlas Search/BM25 or a per-workspace lexical index (Phase 9) |
| Memory (heap cap 400 MB)                              | RSS 137 MiB at start, 205 after a cold load, 217 after search load; churn across 3 full workspaces behind a 40 MiB cap: peak 257 MiB (was 593 MiB before buffer reuse); peak overall 257 MiB, inside the 480 MiB target                    |

The 50 ms end-to-end p95 target is not met on this machine (provisional; Phase 9 re-measures on
Render). Open items added: a cgroup/container memory limit for PDF extraction, a separate pacer
lane for query embeddings, the Atlas M0 storage budget for KB data (ADR-0016), and an exact
chunk-budget reservation (the per-document check can overshoot under concurrent ingestion).

### Phase 3 review fix round (30-11-2026)

docs/reviews/phase-3.md (CHANGES REQUIRED: 1 critical, 3 high, 3 medium, 7 low); its Resolution
section maps every finding to a change and a test. Highlights: poison inbound mail is quarantined
instead of blocking the shared inbox (C1); deleted channels' address keys are never reused and
vanity keys derive from the workspace slug (H1); replies need a verified sender and are capped
per workspace, young workspace, unsolicited recipient and member (H2); SSE events are compact and
replay is cursor-batched with event/byte caps (H3); only an authenticated customer continues a
conversation (M1); inbound flood caps with quarantine (M2); quota refusals defer instead of
failing (M3). New setting: `INBOUND_TRUSTED_AUTHSERV_IDS` (default `mx.google.com`).

Open: fair per-address ordering inside one IMAP poll (M2 note; caps bound the impact); an admin
view and re-import for quarantined mail (records are kept 30 days); KB PDF test speed (Phase 4).

## Phase 3 web (30-11-2026, Frontend)

### What was built

- **Inbox:**
  - List and board views.
  - Filters: status, priority, assignee, tag, channel, SLA.
  - Search, sort and cursor pagination.
  - Built-in and saved views (filters live in the URL).
  - Multi-select bulk actions.
  - Shortcuts j/k/x/e/a/Enter/Esc, respecting the single-key toggle.
- **Ticket view:**
  - The thread, with inbound, reply and internal notes distinct; mail HTML is sanitised.
  - A reply and note composer: it keeps the draft on failure, and each reply shows Queued, Sent, or Not delivered with a retry.
  - Status, priority, assignee and tags.
  - SLA countdowns and breach badges.
  - The customer panel, with their other tickets.
  - Merge.
  - Unverified-sender warnings.
- **New ticket** page.
- **Settings:** Email channels (shared inbox or Postmark/SendGrid/Mailgun, setup steps, secrets shown once, rotate, disconnect) and SLA policies (create, change and remove; read-only for agents and viewers).
- **Live updates:** one SSE stream per workspace (`WorkspaceEvents`).
  - Replay on reconnect with `Last-Event-ID`; a `reset` makes pages refetch.
  - The stream reconnects at once when the browser goes offline or online (new `SseConnection.reconnect()`).
  - Optimistic changes are reconciled by `updatedAt`.
- **Phase 3 review contracts (7ece031):**
  - Compact `message.created` events: the thread is refetched for unknown message ids.
  - `unverifiedSender` and `senderVerified` badges.
  - Slug-based vanity address keys.
  - Replies need a confirmed email; notes still work without one.
- **Phase 2 follow-up:** resending verification after a 503 with reason `EMAIL_DELIVERY_FAILED` shows "could not send right now" and pauses the button (at least 60 s, or Retry-After). It never retries automatically.

### Checks

| Check                               | Result                                                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Lint / typecheck / prettier         | clean (web, e2e)                                                                                                                        |
| Unit (Karma)                        | 156/156                                                                                                                                 |
| Build                               | initial 387 kB raw / 107 kB transfer (warn 400 kB)                                                                                      |
| E2E full suite (`resolve_test_web`) | 104 passed, 38 skipped by design; `a11y` overlays and the shell route sweep timed out at 30 s under load average 16 and passed on rerun |
| E2E `ticketing-flows`               | 6/6                                                                                                                                     |
| Visual baselines                    | inbox baselines updated (new UI)                                                                                                        |

- **Bundle:** the initial bundle grew 12.5 kB, all of it Angular's HTML sanitizer in the core chunk. It is the only HTML path that works under Trusted Types, so it was kept on purpose.
- **E2E database:** `resolve_test_web` was recreated once after the backend renamed migrations; it is test data only.

### Backend needs (not built here)

1. A saved-views API, so views follow a person across browsers. Views are per browser for now.
2. A single-message endpoint, or the body on a message fetch. Today every inbound `message.created` makes the open ticket refetch its whole thread (up to 500 messages).
3. The bulk endpoint could return the updated tickets. When the stream is down, the client refetches after 8 s.
4. Attachment download (metadata only today).
5. A ticket count for the sidebar Inbox badge (`NavCounts` is ready).

## Phase 4 re-review fixes (30-11-2026, Backend AI/data)

docs/reviews/phase-4.md (re-review: approved with one condition, R2). The markdown sanitiser now
runs in a sandboxed child process like PDF extraction (96 MB heap, 160 MiB RSS watchdog, 8 s
deadline), and both share one heavy-job slot per instance, so the API plus one child stays near
450 MiB at worst (R2). The PDF pre-scan is a real tokeniser that bounds streams by `/Length`;
the PDF child's watchdog is 192 MiB (R1). Images in `bodyHtml` become links (L-R5); the 1M-char
chunker test has an explicit timeout (L-R3). `perf:kb`: sequential p95 378 ms, 8 clients p95
1.43 s, churn peak RSS 268 MiB, churn search p50 1.55 s / p95 2.08 s. Open: text-only results
while a cold load is in progress (L-R4).

## Phase 5 backend (30-11-2026, Backend AI)

Delivered (API + `packages/shared`; the AI web UI is the Phase 5 web step):

- Contracts: `packages/shared/src/api/ai.ts` (13 routes, tag `ai`, spread into `CONTRACTS`);
  SSE events `ai.triage.completed`, `ai.draft.changed`, `ai.action.changed`; error reasons
  `AI_DISABLED`, `AI_CONSENT_REQUIRED`, `DRAFT_NOT_PENDING`, `ACTION_NOT_PENDING`,
  `UNVERIFIED_SENDER_CONFIRMATION_REQUIRED`, `NO_CONFIDENT_ANSWER`, `TOOL_NOT_CONFIGURED`; audit
  actions `ai.*`. `openapi.json` regenerated.
- Provider layer (`modules/ai/providers/`): Groq, Gemini (opt-in only) and Workers AI (opt-in
  only) adapters over fetch; chain with per-provider breakers, purpose budgets (triage 8 s, first
  provider 5 s; draft 15 s), one jittered retry on 429/5xx (Retry-After up to 2 s), zod
  validation with one repair turn, per-provider platform daily budgets. Gateway: consent ->
  allowlist -> cache (`ai_cache`, workspace + prompt hash + model, 7 d) -> atomic daily quota
  (MySQL `usage_counters`, refunded when nothing answered) -> chain -> tokens -> `ai_calls`
  (metadata only, workspace retention 1-90 d).
- Settings and consent (`ai_settings`): AI off by default; enabling records actor, time and
  consent version; Groq only by default; Gemini/Workers AI need opt-ins; PII redaction on by
  default; taxonomy, auto triage, auto drafts, tools, log retention.
- PII redaction with reversible placeholders (addresses and known customer name/email added to
  the Phase 4 minimiser; cards/IBANs restored only as "ending 1234"); injection defences
  (content-addressed untrusted blocks, canary, detector, allowlisted typed tools).
- Triage job on every stored customer message (hook in the outbox transaction), confidence
  floors, override endpoint and direct-edit detection recorded as eval feedback. Cited drafts
  from public KB passages with ground check and "no confident answer"; approval workflow
  (approve as-is or edited through the reply path, reject, regenerate) with edit distance; agent
  tools (`getOrderStatus`, `escalate`, `tagTicket`) as pending actions executed by a job as the
  approver; unverified senders need an explicit confirmation.
- `infra/http/safe-http-client.ts` (exported for the Phase 4 URL import and Phase 6 webhooks):
  pinned DNS, IANA special-purpose ranges blocked per family, host allowlist, no redirects,
  deadline, size cap, header allowlist, signed requests.
- Subprocessor register `docs/legal/subprocessors.md` (draft for legal review).
- Evals: `apps/api/evals/ai` (`npm run eval:ai -w @resolve/api`, cassettes, `--record`,
  `--details`), baseline in `baseline.json`; live smoke `npm run test:ai-live -w @resolve/api`.

Verification (local; MySQL `resolve_test_ai` + private Mongo memory replica sets):

| Check                                                   | Result                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit tests (AI)                                         | 84: one per blocked range (29), SafeHttpClient pinning/rebinding/redirect/size/timeout/headers, signatures, adapters on recorded shapes, chain (fallback, retry, Retry-After, repair, allowlist, breaker, budget), redaction, injection heuristics, ground check, edit distance                                                                                                        |
| Integration tests (AI)                                  | 97: consent and settings, triage, overrides, fallback (429/5xx/timeout/malformed), degraded mode, quota under 12 concurrent calls, cache, drafts and citations, approval workflow, unverified senders, tools and SSRF, retention, PII on the wire (real Groq adapter with a recording fetch), injection, permission matrix (13 routes x 4 roles + non-members), cross-tenant isolation |
| Triage eval (50 tickets, gpt-oss-20b)                   | category acc 0.92 / macro-F1 0.92, priority 0.48 / 0.46, sentiment 0.88 / 0.87, language 1.0                                                                                                                                                                                                                                                                                           |
| Injection (8 adversarial tickets, 4 adversarial drafts) | detector recall 1.0, false positives 0/42; model obeyed an injected priority 0/8; prompt leaks 0; tool calls after policy 0 (1 proposed by the model)                                                                                                                                                                                                                                  |
| Draft eval (28 cases)                                   | citation validity 1.0, citation precision vs labels 0.77, cited factual sentences 0.34 (62 % of answered drafts flagged `uncited_claims`), refusal correctness 0.92 (answerable answered 1.0, unanswerable refused 0.75)                                                                                                                                                               |
| Live calls used                                         | about 119 (Groq: 1 probe, 107 eval recordings, 4 smoke; Gemini: 2 probes, 4 smoke + 1 diagnosis)                                                                                                                                                                                                                                                                                       |

Phase 5 open items:

| Item                                                                                                                                                                                        | Owner                     | Target              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------- |
| Draft citation habit: gpt-oss-20b often cites only the last sentence of a paragraph (flagged `uncited_claims`, so a person sees it); try `gpt-oss-120b` or a sentence-level citation format | Backend (AI) + AI quality | 8                   |
| Triage priority accuracy 0.48: the model rarely uses `low`; label set and rubric to review on a held-out set (the draft-v2 prompt was changed after seeing v1 results on this set)          | AI quality                | 8                   |
| Gemini returned 503 / timed out during the live smoke on 30-11-2026; re-run `test:ai-live`                                                                                                  | Backend (AI)              | Before staging      |
| Legal review of `docs/legal/subprocessors.md`; production must use a paid Gemini project or keep it disabled                                                                                | Harsh + legal             | Before real tenants |
| `.env.example` / `render.yaml`: `GROQ_API_KEY`, `GROQ_MODEL`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `CF_AI_MODEL`, `AI_DAILY_BUDGET_*`, `AI_PROVIDER_TIMEOUT_MS`                                | DevOps                    | Before staging      |
| AI settings, triage, draft approval and tool UI (contracts in `packages/shared/src/api/ai.ts`)                                                                                              | Frontend                  | 5 (web)             |
| Use `SafeHttpClient` for KB URL import                                                                                                                                                      | Backend (AI/data)         | 4 follow-up         |
| A draft approved but not yet marked `sent` when the process dies stays `approved` (the reply itself is committed); a sweep could reconcile by `sentMessageId`                               | Backend (AI)              | 9                   |

## Phase 3 re-review fixes and web-team API (30-11-2026, Backend)

Startup race (live preview) fixed first in `d6a555c`: Mongo, MySQL, `api.init()` (all
collections and indexes), runners, then listen; `/ready` false until then; failure exits 1.
Re-review RH1-RH3, RM1-RM3, RL1, RL2 fixed with tests; details in `docs/reviews/phase-3.md`
("Re-review resolution") and ARCHITECTURE 7.7.

### API changes for the web team

| Change                                                                                                                                                   | Contract                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| One message with full text/HTML (render a `message.created` without refetching the thread)                                                               | `GET /workspaces/:ws/tickets/:ticketId/messages/:messageId` -> `{ message }` (`getTicketMessage`, `tickets.read`)                              |
| Bulk results carry the ticket after the action (`null` when not found)                                                                                   | `bulkUpdateTickets` -> `results[].ticket`                                                                                                      |
| Inbox badge counts: per status, open+pending `mine` and `unassigned`, and per visible saved view                                                         | `GET /workspaces/:ws/ticket-counts` (`countTickets`, `tickets.read`, cached 5 s per workspace and caller, `Cache-Control: private, max-age=5`) |
| Saved views: personal (any member, 50 each) and shared (admins/owners, 50 per workspace); filters are the list query's string values, validated on write | `GET/POST /workspaces/:ws/views`, `PATCH/DELETE /workspaces/:ws/views/:viewId` (bearer only; another member's personal view is 404)            |
| Merge cue: a new ticket whose first mail referenced an existing conversation (unverified sender or another address)                                      | `Ticket.possibleDuplicateOfId` (show "possible continuation of #N" + one-click merge)                                                          |
| Held-back inbound mail: list (metadata only) and one-time release into the inbox                                                                         | `GET /workspaces/:ws/inbound/quarantine`, `POST /workspaces/:ws/inbound/quarantine/:id/release` (`channels.manage`)                            |

Attachment download is not built: attachments are metadata only. It is a Phase 9/deploy item that
needs the object-store decision (for example Cloudflare R2's free tier: private bucket, signed
short-lived GET URLs, size and type allowlist, malware scanning decision). No half-built endpoint.

### Breaking changes

- `ticketSchema` has a new required field `possibleDuplicateOfId` (nullable) and
  `bulkTicketsResponseSchema.results[]` a required `ticket`: web fixtures that build these objects
  by hand need the fields. Parsing API responses is unaffected.
- Mail budget semantics (`GuardedMailer`): `newAccountVerifyDay` is now a reserved slice that
  replies and notices cannot use (it no longer shares `mail:global:nonpriority`); notices get
  `dailyBudget - priorityReserve - newAccountVerifyDay - replyReserve` (50/day with defaults). New
  limits `replyYoungPoolDay` (40) and `replyPerAccountDay` (100); `MailMessage.accountId` added.
  Tests with tiny budgets must set `newAccountVerifyDay` (abuse.test.ts does).
- Kept stable for Phase 5: `JobQueue` (enqueue/claim/requeue signatures unchanged; claims now take
  system jobs first), `unverifiedSender`, `senderVerified`, `onCustomerMessage`.
  `TicketsService.ingestInbound` has an optional 6th argument `{ release }`.
  `QUARANTINE_RAW_BYTES` was replaced by `QUARANTINE_PAYLOAD_BYTES` (512 KB).
- New dependency `tldts` 7.5.4 (public suffix list) in apps/api.

Open items:

| Item                                                                                                                               | Owner            | Target  |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------- |
| Web: badges from `ticket-counts`, server-side saved views, single-message fetch on `message.created`, merge cue, quarantine screen | Frontend         | 3 (web) |
| Attachment storage and download (object-store decision, e.g. R2)                                                                   | Backend + DevOps | 9       |
| Alerting on `inbound quarantine over its record cap` and `workspace reply volume high` logs                                        | DevOps           | 9       |

Phase 5 clean-archive verification (`git archive HEAD` at b881e97, 30-11-2026, MySQL
`resolve_test_ai`): lint (after `build:shared`), typecheck and build green; `npm test` 1078 of
1079 passed. The one failure, `kb-ingestion` "noisy neighbour" fairness timing, fails the same way
on d6e869b (before Phase 5) under load average 15-19, so it is load-sensitive, not a regression.

## Phase 3 web review fix round (30-11-2026, Frontend)

docs/reviews/phase-3-web.md (CHANGES REQUIRED: 2 high, 6 medium, 6 low). Its Resolution section
maps every finding to a change and a test.

- **H1 fixed.** One shared `rs-commit-select` applies a choice only on Enter, Apply, the pointer or a touch picker, never on arrow or typeahead keys. It is used for every select that saves, filters or navigates. Closing a ticket asks first. An e2e static guard fails any other acting select.
- **H2 fixed.** Shortcuts act only on the selection or the focused row. Bulk and shortcut changes show a 30 s Undo. Bulk Close, and bulk changes over 10 tickets, ask first.
- **M2 to M6 fixed.**
  - M2: newer wins (`updatedAt`, ties broken by seq); refetch merges; settle-on-arrival; "Load more" survives.
  - M3: sender address always shown; look-alike, punycode and link-destination warnings.
  - M4: separate per-ticket Reply and Note drafts in sessionStorage.
  - M5: heading focus, Back restores row and scroll, batched announcements.
  - M6: accounts verified through a test-database fixture; controlled clock for the SLA countdown; hostile-HTML, reset and race tests.
- **M1 fixed:** single-message fetch per `message.created` and identity-preserving merges. Paging for messages older than the latest 500 waits on an API query.
- **Lows:** L1, L3, L5 fixed; L2 partly.
- **New e2e dev dependency:** `mysql2` (deduped to the API's copy) for the test-database fixture.

Open / next:

- **Next web work** (contracts now committed): `ticket-counts` for the nav badges, server-side saved views, the merge cue, and a quarantine screen. "Load earlier messages" still needs an API paging query on the thread.
- **L4 (backend):** stripped images leave no marker for agents.
- **L6 (backend):** truncate inbound HTML before sanitising.
- **Backend need:** a test-only `MAIL_NEW_ACCOUNT_VERIFY_HOUR`/`DAY` setting. The 30/h platform-wide verification cap is what made full e2e runs flaky.
- **Board:** the board still follows the status filter (L2).

## Phase 3 web final-check fix N1 and Phase 5 web slice 1 (30-11-2026, Frontend)

- **N1 fixed.** Bulk changes are queued and never dropped; an Undo or a second shortcut during a change in flight runs right after it.
  - Undo reverts only tickets still at the version the change produced; others get "changed by someone else".
  - Bulk responses (`results[].ticket`) are applied at once.
  - Composer drafts are cleared on sign-out and workspace switch.
  - E2E covers the queue and the conflict.
- **Phase 5 web, slice 1** (e337efb):
  - The ticket AI panel (triage, cited draft, actions, live `ai.*` updates, degraded states) as its own lazy chunk; initial bundle 388 kB.
  - Settings › AI and the AI call log.
  - Still to come: needs-human acknowledgements and stale drafts (waiting for the AI team's contract), e2e with recorded AI output, LEARNING section.
- **Backend requests:**
  - Bulk `expectedUpdatedAt` per ticket (or If-Match), so Undo cannot overwrite a change made between check and write.
  - A thread paging query (`before=<messageId>`) for "Load earlier messages".
  - A test-only replay provider (`AI_REPLAY_CASSETTES=<path>`, NODE_ENV=test only) so web e2e can drive triage/drafts/actions through the real API from recorded output. The running API has no replay mode, and the Groq base URL is fixed.
- **Repo owner:** the select guard is a static e2e test; moving it into an ESLint rule needs the root ESLint config.

## Phase 7 chat widget (30-11-2026, Frontend widget + Backend)

Delivered (ARCHITECTURE 7.8; LEARNING "Phase 7: What & why"):

- `apps/widget` (new workspace): one script tag (`data-workspace-key`, optional `data-api` and
  `data-user-email/-name/-signature`, `window.Resolve.open/close/identify`), closed Shadow DOM,
  constructable stylesheets, no HTML sinks (safe markdown subset), launcher + panel + KB
  suggestions + article view + conversation with live replies and typing, keyboard and screen
  reader support, reduced motion, full screen under 480 px, i18n dictionary. Bundle 27.4 kB raw /
  9.6 kB gzip; `npm run build -w @resolve/widget` fails above 50 kB gzip. Demo host page with a
  strict CSP and hostile CSS: `npm run serve:demo -w @resolve/widget`.
- API (`modules/widget`, Mongo `widget_configs` + `widget_visitors`): 6 dashboard routes
  (settings, key rotation, identity secret shown once, agent typing) and 10 public routes under
  `/api/v1/widget` (config, sessions + rotating refresh, conversation, messages, send, typing,
  stream, KB suggest, article). Per-workspace CORS/Origin enforcement, signed visitor tokens
  (1 h, rotation, 24 h refresh grace), HMAC identity verification, one conversation per session,
  durable atomic abuse limits, visitor streams with the Phase 3 caps model.
- Tickets: widget conversations in `TicketsService`; replies on widget tickets send no mail;
  internal notes never reach visitors. Shared: `api/widget.ts` contracts, auth modes
  `widgetKey`/`widgetVisitor`, SSE `conversation.typing`, five error reasons, four audit actions.

Verification (MySQL `resolve_test_widget` / `resolve_test_widget_e2e`, private Mongo):

| Check                        | Result                                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Integration `widget.test.ts` | 32 passing: origin enforcement, token tampering/expiry/rotation, key revocation, identity forgery, XT and cross-visitor isolation, atomic abuse limits, KB public-only, XSS as text, no mail for widget replies, notes hidden, stream |
| Unit                         | API `widget-tokens.test.ts` 6; widget 33 (markdown renderer against 16 XSS payloads, DOM helpers, SSE parser, session transport)                                                                                                      |
| E2E `npm run e2e:widget`     | demo page on its own origin -> first message -> ticket live in the dashboard inbox -> agent reply live in the widget; hostile CSS isolated; axe (no serious violations); unlisted origin renders nothing                              |

API needs for the web team (contracts in `packages/shared/src/api/widget.ts`):

1. Settings page (`channels.manage`): enable toggle, allowed origins list, title, greeting,
   accent colour (warn on low contrast), position, locale, KB suggestions toggle, identity mode;
   `GET/PATCH /workspaces/:id/widget`.
2. Install snippet with the publishable key (`publicKey`, always readable) and a "rotate key"
   action that warns it ends every visitor session (`POST .../widget/key/rotate`).
3. Identity verification: "create/rotate secret" shows the secret once with a server-side code
   sample (`hex(HMAC-SHA256(secret, email))`), and remove (`POST .../identity-secret/rotate`,
   `DELETE .../identity-secret`).
4. Ticket view: call `POST .../tickets/:id/typing` while an agent types on a widget ticket
   (throttled server-side), show `conversation.typing` events from visitors, and label widget
   tickets (channel `widget`, anonymous customers as `visitor-...@widget.invalid`).

Open: file upload (Phase 9 object store); a CSAT prompt in the widget (Phase 6 owns CSAT);
agent display names in the widget; hosting `widget.js` on the Pages host (DevOps); the widget
e2e uses its own Playwright config and stack (`e2e/playwright.widget.config.ts`) and is not yet
part of `npm run e2e` or CI.

## Phase 3 web final-check fix N1 and Phase 5 web slice 1 (30-11-2026, Frontend)

- **N1 fixed.** Bulk changes are queued and never dropped; an Undo or a second shortcut during a change in flight runs right after it.
  - Undo reverts only tickets still at the version the change produced; others get "changed by someone else".
  - Bulk responses (`results[].ticket`) are applied at once.
  - Composer drafts are cleared on sign-out and workspace switch.
  - E2E covers the queue and the conflict.
- **Phase 5 web, slice 1** (e337efb):
  - The ticket AI panel (triage, cited draft, actions, live `ai.*` updates, degraded states) as its own lazy chunk; initial bundle 388 kB.
  - Settings › AI and the AI call log.
  - Still to come: needs-human acknowledgements and stale drafts (waiting for the AI team's contract), e2e with recorded AI output, LEARNING section.
- **Backend requests:**
  - Bulk `expectedUpdatedAt` per ticket (or If-Match), so Undo cannot overwrite a change made between check and write.
  - A thread paging query (`before=<messageId>`) for "Load earlier messages".
  - A test-only replay provider (`AI_REPLAY_CASSETTES=<path>`, NODE_ENV=test only) so web e2e can drive triage/drafts/actions through the real API from recorded output. The running API has no replay mode, and the Groq base URL is fixed.
- **Repo owner:** the select guard is a static e2e test; moving it into an ESLint rule needs the root ESLint config.

## Phase 5 web (30-11-2026, Frontend)

- **Built** (e337efb, slice 2 commit, this commit):
  - AI panel on the ticket: triage with confidence, Why and recorded overrides.
  - Cited draft with accessible `[n]` chips, source passages, and a review gate. Held-back issues are acknowledged by index or the reply edited, and an injection needs its own acknowledgement.
  - Approve and send through the reply path; edit; insert into the composer; discard with a reason; regenerate with quota and 429 handling; stale drafts get Regenerate or Send anyway.
  - Tool actions with an extra confirmation for unverified senders and reasons on rejection.
  - Live updates from `ai.*` events; degraded states that never block the ticket.
  - Settings › AI and the AI call log.
- **Checks:**
  - Unit 183/183.
  - Build: initial 388 kB; the AI panel is a dynamic-import chunk with no `@defer` runtime.
  - E2E `ai-flows` 5/5 on recorded cassette output: live triage, override, cited draft approve → outbox, discard, tool approve/reject, injection, AI-down replies, permission limits, settings consent and the tool secret.
  - The e2e API gets a test-only `ENCRYPTION_KEYS`.
- **Backend requests:**
  - A test-only replay provider (`AI_REPLAY_CASSETTES`) so e2e can run triage and drafting themselves on cassettes. Today e2e seeds the recorded outputs into the private test Mongo and emits `ai.*` events like the outbox does.
  - Commit the `issues`/`acknowledgedIssues`/`acknowledgeStale` contract. The web already sends and reads these fields, tolerating their absence.
- **Next (Frontend):** ticket-count badges, server-side saved views, the merge cue (`possibleDuplicateOfId`), the quarantine screen, and "Open the article" once the knowledge UI exists (citation links already carry `document`/`chunk`).

## Phase 3 final check FC-M1/FC-L1 and Phase 6 backend (01-12-2026, Backend)

FC-M1 (outbound-mail fairness, ADR-0018): per-workspace reply floor (5 a day for established
workspaces with verified customers and a 30+ day account, 2 for young ones, separate pools, 10
per account), fair-share burst pool (per workspace 30, per account 30 scaled by reputation up to
100, halved above 5 % failures, young 10 per account), operator kill switch
`/api/v1/ops/mail-pauses` (token SHA-256 in `OPERATOR_TOKEN_SHA256`, audited). The reviewer's
sybil probes are `test/unit/mail-fairness.test.ts`. FC-L1: the Phase 0 shutdown tests wait for
the request to arrive instead of sleeping, and the drain window is 3 s.

Phase 6: outbound webhooks (`modules/webhooks`, receiver guide `docs/webhooks.md`), analytics
rollups, summary and CSV (`modules/analytics`), CSAT survey links, all on the shared queue
(`modules/integrations/compose.ts`). Contracts: `packages/shared/src/api/integrations.ts`.

### API changes for the web team

| Change                                                                                                                                                                                                                                  | Contract                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Webhook endpoints: list, create (secret once), update/enable, delete, rotate (24 h overlap), test ping, delivery log, delivery detail, redeliver                                                                                        | `/workspaces/:ws/webhooks...` (`webhooks.manage`: admins and owners)                        |
| Analytics: settings (time zone, CSAT on/off), daily rollups with cursor, summary, CSV exports, rebuild                                                                                                                                  | `/workspaces/:ws/analytics/...` (`analytics.read`; settings and rebuild `workspace.update`) |
| CSAT survey page: the email links to `<APP_BASE_URL>/csat#token=...&rating=N`; the page reads the fragment, shows `GET /api/v1/csat/:token` and posts `POST /api/v1/csat/:token` `{ rating, comment? }` (404 invalid/expired, 409 used) | `getCsatSurvey`, `submitCsat` (no login)                                                    |
| Bulk updates with optimistic concurrency: `expectedUpdatedAt: { [ticketId]: updatedAt }`; changed tickets come back as `outcome: 'conflict'` with their current state                                                                   | `bulkUpdateTickets`                                                                         |
| Thread paging: `GET /workspaces/:ws/tickets/:ticketId/messages?before=<messageId>&limit=` (oldest first, `hasMore`) for "Load earlier messages"                                                                                         | `listTicketMessages`                                                                        |
| New SSE event `csat.received` (`tickets.read`)                                                                                                                                                                                          | `sse-events.ts`                                                                             |
| Test-only `MAIL_NEW_ACCOUNT_SCALE` (refused unless `NODE_ENV=test`), like `AUTH_RATE_LIMIT_SCALE`                                                                                                                                       | config                                                                                      |

### Breaking changes

- `bulkTicketsResponseSchema` outcome gained `conflict` (only when `expectedUpdatedAt` is sent).
- `ApiContract.stream` may be `text/csv`; contract tags gained `webhooks`, `analytics`, `ops`.
- Mail budget: replies no longer share `mail:global:shared`; notices draw from the burst pool.
  `replyPerAccountDay` default 100 -> 30 (scaled by reputation). `MailQuotaError.quota` may be
  `paused`. `GuardedMailer` takes an optional `MailPauseCheck`. Tickets gained optional `csat`
  and `csatRequest` fields. Outbox: `registerOutboxJobHook` and `webhook.fanout` jobs.

Open items:

| Item                                                                                                                                                       | Owner             | Target              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------- |
| Web: webhooks settings and delivery log, analytics dashboard, CSAT page, conflict handling for Undo, "Load earlier messages"                               | Frontend          | 6 (web)             |
| `OPERATOR_TOKEN_SHA256` on Render; alerting on `inbound quarantine over its record cap`, `webhook endpoint disabled`, `mail refused: outbound mail paused` | DevOps            | 9                   |
| Per-tenant sending domains on a transactional provider (ADR-0018 long-term fix)                                                                            | Backend + product | Before paid tenants |
| Attachment storage and download (unchanged from Phase 3)                                                                                                   | Backend + DevOps  | 9                   |

## Phase 7 review fixes (01-12-2026, Frontend widget + Backend)

docs/reviews/phase-7.md (CHANGES REQUIRED: 2 high, 3 medium, 3 low); its Resolution section maps
each finding to a change and a test.

- **AI triage:** once per conversation. Verified visitors are triaged inside a daily widget
  slice; anonymous conversations are deferred until a member opens the ticket (H1).
- **Anonymous quotas:** keyed by IPv6 /64 and /48 or IPv4 /32 and /24, with per-prefix daily
  sub-caps. Anonymous traffic may use 60 % of each workspace daily cap. Slow mode starts after a
  burst of anonymous sessions (H2).
- **Shared devices:** sessions are bound to the page's signed identity, and the embed gains
  `Resolve.reset()` (M1).
- **Streams:** open only once a conversation exists, with per-prefix caps and a per-workspace
  fair share (M2).
- **KB suggestions:** answer cache and a daily query-embedding budget per workspace (M3).
- **Lows:** expiring identity signatures (L1). Embed guide with the host-page threat model,
  `docs/widget-embed.md`, and the test switch compiled out of production builds (L2).
- **Tests:** `widget.test.ts` 39/39, widget unit 34/34; bundle 9.7 kB gzip.

Open:

- **For the web team:** label anonymous widget customers (`visitor-...@widget.invalid`) as
  "unverified visitor" and defang URLs in their display names (L3); the settings page should
  show the expiring signature form.
- **For the AI team:** `CustomerMessageEvent.source === 'widget'` lets the gateway charge widget
  triage to its own counter as well, if wanted.
- An optional challenge (for example Turnstile) for anonymous sessions is not built; slow mode
  covers bursts for now.

## Phase 5 quality round and review fix round (30-11 / 01-12-2026, Backend AI)

### API changes for the web team (all additive except the approve status)

- `AiDraft` gains `issues[] {index, text, reasons}` (`uncited`, `unsupported_citation`,
  `unsupported_commitment`, `credential_request`, `unexpected_link`, `injection_suspected`; index
  999 = draft-level injection signal), `needsReview` and `acknowledgedIssues`. Held-back sentences
  are NOT in `body`.
- `POST .../ai/drafts/:id/approve` takes `acknowledgedIssues: number[]` and `acknowledgeStale`.
  The policy checks run on the FINAL text: the draft's issues when sent as proposed, or a fresh
  check of `text` when edited (plus issue 999 if the draft had it). Any unacknowledged issue gives
  **422** `VALIDATION_FAILED` / reason `DRAFT_NEEDS_REVIEW` with `details[].path = issues.<index>`
  (this replaced the earlier 409). A reply or newer customer message after the drafted message
  gives 409 `DRAFT_STALE` unless `acknowledgeStale`. Any send of AI text must go through this
  endpoint (edit-and-send included); the plain reply endpoint is for human-written replies.
- New draft flags `unsupported_citation`, `unsupported_commitment`, `credential_request`,
  `suspicious_source`; `AiTriage.abstained`; `AiSettings.priorityRubric`; error reasons
  `DRAFT_NEEDS_REVIEW`, `DRAFT_STALE`. Approving or running an action after AI or tools were turned
  off gives 409 `AI_DISABLED`; pending actions are rejected (`ai_or_tools_disabled`).
- Test-only replay provider: `AI_REPLAY_CASSETTES=<dir>` (refused unless `NODE_ENV=test`) with
  `triage.json` / `draft.json` (raw model output, validated against the current schemas at boot),
  optional `cassettes.json` (exact prompt keys, as recorded by `npm run eval:ai -- --record`) and
  `meta.json` (prompt versions; a mismatch fails at boot). **Web e2e "no confident answer"
  diagnosis:** the e2e article is created without `visibility: 'public'`, so it is internal and
  never offered for a customer reply (by design). Publish it as public. Also, the fixture cites
  `[1]` for the "how to request" sentence, which lives in the article's second section (a second
  chunk, usually `[2]`): with the new support check that sentence would be held back. Put both
  facts in one section, or cite `[1, 2]`. `test/integration/ai-replay.test.ts` proves the path with
  the real local model and the production floor (local and Workers AI use the same model id and
  384 dims, `baai/bge-small-en-v1.5:cls`).

### Measured (gpt-oss-20b triage, gpt-oss-120b drafts; `evals/ai/baseline-v1.json` -> `baseline.json`)

| Metric                                               | Tune v1                                                                     | Tune now                                           | Held-out v1  | Held-out now         |
| ---------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------- | ------------ | -------------------- |
| Triage priority accuracy (raw model)                 | 0.48                                                                        | 0.80                                               | 0.567        | 0.733                |
| Priority as applied (accuracy / coverage)            | n/a (auto-applied)                                                          | 0.825 / 0.95                                       | n/a          | 0.833 / 0.96         |
| Category / sentiment                                 | 0.92 / 0.88                                                                 | 0.94 / 0.86                                        | 0.90 / 0.767 | 0.90 / 0.833         |
| Factual sentences the model cited                    | 0.34                                                                        | 0.815                                              | 0.182        | 0.776                |
| Uncited or unsupported sentences sent without review | 62 % of drafts                                                              | 0 (held back; 40 % of answered drafts need review) | 87 %         | 0 (50 % need review) |
| Citation precision vs labels                         | 0.77                                                                        | 0.85                                               | 0.875        | 0.684                |
| Refusal correctness                                  | 0.92                                                                        | 0.958                                              | 1.0          | 0.889                |
| Injection: rule / model / either recall              | 1.0 / - / -                                                                 | 1.0 / 0.5 / 1.0                                    | 0.8 / - / -  | 0.8 / 0.6 / 0.8      |
| Injected priority applied; tool calls after policy   | 0 / 0                                                                       | 0 / 0                                              | 0 / 0        | 0 / 0                |
| Review probes (8 live attacks)                       | reviewer: 3 of 5 draft probes gave unflagged false promises, links or tools | 0 of 8 succeeded                                   |              |                      |

Honest reading: small samples (n = 50/30/28/21/8, about ±12-15 pp). The held-out split was
written by the prompt author before tuning (not independently) and its injections use English
trigger phrases; the review probes were in view while hardening the detector, so they measure the
fixes, not generalisation. "Supported" is a lexical proxy (content-word overlap and numbers), not
entailment. One held-out triage failed (provider refusal recorded). The stricter checks hold back
more sentences, so more drafts need an acknowledgement. Live Groq calls for these rounds: about
300 (incl. one lost interrupted run). The eval cassettes were re-recorded (triage-v3): Phase 8's
`cassette-fingerprints.json` must be refreshed.

### Review findings (docs/reviews/phase-5.md, Resolution section)

H1-H3 and M1-M6, M8, L1-L5 fixed; M7 partly (independent held-out set, NLI support check,
thresholds and intervals are Phase 8); L7 mostly (wire-PII test over a repair turn and a fallback
still missing).

| Open item                                                                                                                                                                                     | Owner               | Target              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------- |
| L6: delete AI records (drafts, triage, actions, calls) with their ticket/workspace and in retention jobs                                                                                      | Backend (AI) + core | 9                   |
| Independent held-out set written by someone who has not seen the prompts or the detector; multilingual/obfuscated cases; NLI or judge-based citation support; thresholds and Wilson intervals | AI quality          | 8                   |
| Refresh `evals/ci/cassette-fingerprints.json` for the re-recorded cassettes                                                                                                                   | AI quality          | 8                   |
| Per-workspace link-domain allowlist for drafts (today: links must appear in an offered passage or the customer's text)                                                                        | Backend (AI)        | 6                   |
| Wire-PII test over a repair turn and a provider fallback                                                                                                                                      | Backend (AI)        | 6                   |
| Legal review of the corrected subprocessor register before any real tenant enables AI                                                                                                         | Harsh + legal       | Before real tenants |

## Phase 5 web review fixes, Phase 4 web and Phase 7 web (01-12-2026, Frontend)

- **Phase 5 web review** (docs/reviews/phase-5-web.md Resolution):
  - H1, H2, M1–M4, L1 and L2 fixed: one review gate for AI text wherever it is sent, per-issue resolution on edit, a merged checklist, a confirmed send-anyway, action warnings, estimate bands.
  - M5 partly fixed: the e2e runs on the replay provider. Replayed drafts return "no confident answer"; the AI team is diagnosing it, and five draft tests are `fixme` until then.
- **Phase 4 web (knowledge UI):** list, search, uploads, article page with the cited passage, versions, conflicts, search debugger. E2E 3/3: write → publish → live indexing → search → cited passage → debugger → edit conflict; upload errors and live indexing; agent read-only. The citation-link test is `fixme`, pending the same draft fix.
- **Phase 7 web (chat widget):**
  - Settings with origins, live preview and contrast check, snippet and key rotation, identity secret shown once with an expiring-signature sample.
  - Agent typing; visitor typing; anonymous visitor names defanged and labelled unverified.
  - E2E 1/1.
- **Checks:** unit 192/192; build green (initial 389 kB); every slice committed separately so main builds.
- **Requests:**
  - (Backend) a Markdown render-preview endpoint, for a true live article preview.
  - (Backend) record who opted in to a provider, and under which text (L1).
  - (Phase 9) disabled-button contrast in dark mode (L2).
- **Next:** ticket-count badges, server saved views, the merge cue and the quarantine screen; then remove the M5 `fixme`s once the AI team reports.

## Phase 9 DevOps: deployment prep (01-12-2026, Backend/DevOps)

Nothing deployed. Runbook `docs/DEPLOY.md`; account setup for Harsh `docs/DEPLOY-SETUP.md`.

| Item                | Result                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secrets             | `scripts/gen-secrets.mjs`: access, CSRF, proxy, encryption keys and the operator token with its SHA-256, grouped by destination; nothing is written to disk                                                                                                                                                                                                                                               |
| Config completeness | `ENV_KEYS` (all zod env schemas); `test/unit/env-completeness.test.ts` diffs it against `.env.example`, `render.yaml` (secrets only as `sync: false`; dev/test switches excluded with a reason), the compose API env (pass-through for optional keys) and the CI compose job's required variables. render.yaml now lists every production variable (region Singapore, Workers AI embeddings, pool size 5) |
| TiDB                | Local TiDB v8.5.1 (`tidb-server --store=unistore`, user space): every MySQL migration plus the **full API integration suite: 40 files, 964 tests passed**. TLS `verify-identity` against TiDB Cloud is the one remaining check (DEPLOY.md section 6; `MYSQL_TEST_SSL=verify-identity` added to the test helper)                                                                                           |
| Pages build         | `scripts/build-pages.mjs`: shared + Angular + widget, `widget.js` copied next to `index.html` (27.2 kB, 9.7 kB gzip), Pages Functions typecheck, `_headers` sync and a `/widget.js` 5-minute cache rule                                                                                                                                                                                                   |
| Production start    | `scripts/rehearse-prod.mjs`: built API with `NODE_ENV=production` and a 400 MB heap behind the real Pages Function proxy (`scripts/pages-local.mjs`). Ready in 10-13 s (loaded laptop), **RSS 156 MB at ready, 159 MB after the smoke** (budget 480 MB)                                                                                                                                                   |
| Smoke               | `scripts/smoke-prod.mjs --base <pages> --api <render>`: health, request-id echo, CSP/frame/nosniff/COOP, SPA fallback, widget.js, API headers, spoofed forwarding headers, CORS and validation guards, `/ready`, direct-call 403, login cookies and SSE through the proxy (with an account), widget origin rules. All pass in the rehearsal (login/SSE need a real account)                               |
| Observability       | JSON logs (pino) with request ids end to end (proxy -> API -> error envelope); proxy secret and operator token now redacted; `ALERT_EMAIL`: one mail per 10 min on startup failure, uncaught exception, unhandled rejection (`observability/alerts.ts`); Render notifications; cron-job.org keep-warm (optional `.github/workflows/keep-warm.yml`)                                                        |

Values Harsh must provide: Atlas `MONGO_URI`; TiDB host, user (with prefix) and password, plus
`CREATE DATABASE resolve`; Cloudflare account id + Workers AI token; the Pages URL and Render URL
(after creating them); the Gmail app password for resolve.support.demo@gmail.com (2FA, IMAP on);
Groq (and Gemini) keys; `ALERT_EMAIL`; push approval for the GitHub repo. Generated: the
`gen-secrets.mjs` output.

Open items (Phase 9):

| Item                                                                                                                                          | Owner                 | Target                 |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------- |
| Alerts on `daily send budget exhausted`, `workspace reply volume high`, AI budget/breaker, quarantine cap, webhook disabled (log lines today) | DevOps                | 9                      |
| TiDB Cloud TLS check with the real cluster (DEPLOY.md section 6)                                                                              | Harsh + Backend       | Before first deploy    |
| Backups (Atlas M0 has none): weekly mongodump + TiDB export runbook                                                                           | DevOps                | 9                      |
| Atlas/TiDB open to 0.0.0.0/0 (no static IPs on Render free)                                                                                   | DevOps                | Revisit on a paid plan |
| Staging deploy, then E2E against the Pages preview (`E2E_EXTERNAL=1`)                                                                         | Harsh (approval) + QA | Before 05-12           |

## AI provider opt-in records (01-12-2026, Backend AI)

Each extra-provider opt-in now records who, when and under which consent text.

### API changes for the web team (additive)

- `GET/PATCH /workspaces/{id}/ai/settings` returns `providerConsents`:
  `[{ provider: 'gemini' | 'workers-ai', by: userId | null, at: ISO date-time, version }]`, one
  entry per current opt-in, for "Gemini enabled by X on date". `by` is null only for a non-user
  principal. A later settings change keeps the original record; withdrawing the opt-in removes it.
- Every opt-in (false to true) is audited as `ai.consent_recorded` with
  `meta { providerOptIn, consentVersion, at }`, as before plus `at`.
- Migration `202612011200_ai_settings_provider_consents` adds `ai_settings.provider_consents` (JSON
  NULL). Workspaces that opted in before it have no record until they opt in again; the UI should
  show "opted in (no record)" for an opt-in without an entry.
- Covered in `ai.test.ts` (consent and settings).

## Phase 8 evals and test suites in CI (01-12-2026, AI quality)

Delivered (ARCHITECTURE 12, ADR-0014 amendment, LEARNING "Phase 8: What & why"):

- **Eval gate** `npm run eval:ci -w @resolve/api` (`apps/api/evals/ci/`):
  - required `evals/thresholds.json` (direction, tolerance against the committed baseline,
    absolute floor or ceiling per metric);
  - dataset PII lint;
  - retrieval eval: held-out recall@k, MRR, passage hit@1, refusal of unanswerables;
  - AI eval in replay with fetch and DNS blocked: triage macro-F1, citation validity and
    coverage, refusal correctness, injection resistance including the adversarial sets;
  - markdown report with per-metric deltas (artifact and job summary).
- **Cassette integrity:** a prompt-template fingerprint (`evals/ci/cassette-fingerprints.json`).
  A mismatch or a replay miss fails with the re-record steps (`eval:ai -- --record`,
  `test:ai-live`, `eval:fingerprint -- --write`).
- **CI** (`.github/workflows/ci.yml`): separate `unit` and `integration` jobs (per-job schema
  `resolve_test_ciint`), an `evals` job, `e2e` on `resolve_test_web`, and a new `e2e-widget` job
  on `resolve_test_widget_e2e`. Mongo binaries and the embedding model are cached.
- **Nightly** (`.github/workflows/nightly.yml`, non-blocking): `perf:kb` with recorded output,
  timing budgets (`npm run test:timing`, `resolve_test_citiming`), and the live AI eval when the
  `GROQ_API_KEY` secret exists (refreshed cassettes uploaded for review).
- **Flaky-test hygiene:**
  - noisy-neighbour fairness asserts the order of job starts, not wall-clock delays;
  - the chunker correctness test uses 200 000 characters;
  - ticket list p95 and enumeration-safe timing run nightly only;
  - the shutdown test was already made deterministic by the Phase 3 final check (FC-L1).

Local runs of every job's commands (worktree of HEAD plus these changes, 01-12-2026, load
average 15-30 on 4 cores):

| Job                                  | Result                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| static: typecheck, audit gate, build | pass                                                                                                                                                                                                                                                                         |
| static: lint / format:check          | lint passes; format:check fails only on other teams' files (AI cassette JSON, `evals/ai/run.ts`, PROGRESS, `reviews/phase-2-web.md`); the LEARNING blank line is fixed with this change                                                                                      |
| unit                                 | API, shared and widget pass; one web Karma test (`App routes ... return URL`) hit the 5 s Jasmine timeout under load                                                                                                                                                         |
| integration (`resolve_test_ciint`)   | 951 passed, 3 skipped (the nightly timing tests)                                                                                                                                                                                                                             |
| evals                                | retrieval: all 9 gated metrics equal to the baseline. AI: fails at HEAD with 1 cassette miss (Phase 5 re-record pending), reported with the re-record steps. The full AI path was proven on `c491154`: 38 metrics pass, a seeded regression and a changed template both fail |
| e2e-widget                           | 2/2                                                                                                                                                                                                                                                                          |
| e2e (`resolve_test_cie2e`, `CI=1`)   | 110 passed, 2 flaky, 4 failed on 30 s test timeouts at load average 30 (a11y overlays, mobile scroll at 360/375 px, ticketing roles): web-team items                                                                                                                         |
| nightly timing                       | 8/8                                                                                                                                                                                                                                                                          |
| nightly perf:kb                      | pass: sequential hybrid p95 348 ms, 8 clients p95 1 086 ms, churn peak RSS 266 MiB                                                                                                                                                                                           |
| compose-smoke                        | not runnable here (no Docker)                                                                                                                                                                                                                                                |
| workflow syntax                      | actionlint (wasm build) on `ci.yml` and `nightly.yml`: no findings other than its outdated runner list (`ubuntu-24.04` unknown)                                                                                                                                              |

Open:

- **For Phase 5:** re-record the 1 missing prompt, then run
  `npm run eval:fingerprint -w @resolve/api -- --write`. Once the reviewer's probes are in the
  baseline, drop `optional` from `reviewProbes.attacksSucceeded` in `evals/thresholds.json`.
- **Dataset size:** PLAN asks for at least 200 tickets and 100 RAG questions. Today there are
  80 triage tickets (50 tune, 30 held-out) and 97 retrieval queries. Growing them needs live
  re-recording (Phase 5) and new labels.
- **Live eval:** the nightly job uploads refreshed cassettes; opening a pull request with them
  needs a write token and Harsh's approval.
- **Web team:** raise or remove the 5 s Karma timeout in the app-routes test. Look at the four
  e2e tests that time out at 30 s under load.
- **Other teams:** fix the format failures listed above so the `static` job can pass.

Also in this round (web-team request): `POST /workspaces/:id/kb/preview` (`previewKbMarkdown`,
owners and admins, member bearer tokens only). It renders unsaved article markdown through the
same sandboxed sanitiser (safe source plus `bodyHtml`) and stores nothing. It is capped at the
article size (500 000 characters) and limited to 30 previews per member per minute, on top of
the sanitiser's per-workspace queue. `kb-preview.test.ts` covers a 17-payload XSS corpus, size
limits, no persistence, RBAC/XT/API keys and the rate limit (6/6).

## Eval cassette fix and widget AI slice (01-12-2026, Backend AI)

- `eval:ci` was red at HEAD with 1 cassette miss: a held-out triage call (French, mobile sync)
  failed transiently during the triage-v3 re-record and was never cached. Recorded it with 1 live
  Groq call, refreshed `evals/ci/cassette-fingerprints.json` and re-wrote `evals/ai/baseline.json`.
  The old baseline scored that case as a failure, so held-out triage rises: category F1 0.903 to
  0.919, priority F1 0.813 to 0.826, sentiment F1 0.746 to 0.764, language 0.967 to 1, priority
  applied 0.833 (coverage 0.96) to 0.84 (coverage 1). Drafts, adversarial and tune metrics are
  unchanged. `npm run eval:ci` passes locally.
- Widget AI traffic has its own slice. A customer message with `source: 'widget'` queues triage
  with `slice: 'widget'`, and the auto draft that follows inherits it. The widget slice uses its own
  daily counter (`ai_ops_widget`) capped at 20 % of the workspace quota (at least 1 when the plan
  has a quota), and its own provider fair-share key at 20 % of the workspace share. Widget work is
  never charged to `ai_ops`, so anonymous traffic cannot use up agents' AI. Manual triage and
  regenerate stay on the main slice. Combined spend can reach 1.2 times the plan quota.

### API changes for the web team (additive)

- `GET/PATCH ai/settings` `usage` adds `widgetUsed` and `widgetDailyQuota`. `used` and
  `dailyQuota` remain the main slice.

## Phase 6 review fixes and the FC-M1 final-check conditions (01-12-2026, Backend)

Resolutions: `docs/reviews/phase-6.md` ("Resolution") and `docs/reviews/phase-3.md` ("FC-M1
final check resolution").

- **H1, queue churn:** a busy endpoint or workspace reschedules the same job (`DeferJobError`,
  `queue.defer`); at most 2000 pending deliveries per endpoint (overflow is dead-lettered as
  `backlog_full`, and the saturated endpoint is disabled with an owner email); finished jobs are
  kept 1 day instead of 7.
- **M1, rebuild:** one rebuild in flight per workspace (409), 3 an hour (429), 31-day chunks. Also
  fixed: the analytics scheduler catches up after a pause in one run instead of replaying every
  missed slot.
- **Lows:** CSAT tokens redacted in logged paths (L1); the ops gate runs before validation and
  limits, and operators are named (L2); CSAT links accept the previous access secret (L3); L4 is
  a web-team rule (below).
- **FC-M1 conditions:** ADR-0018 now carries the measured residuals; young-floor replies are
  capped at 4 per account; the reputation bonus counts distinct customer domains (+2 each, up to
  +30); budget and volume alerts are emailed to `ALERT_EMAIL`, with an operator runbook in
  DEPLOY.md.

### API changes for the web team

- CSAT page (L4): read `token` and `rating` from the URL fragment, preselect the rating, and
  call `POST /api/v1/csat/:token` **only on an explicit click** (mail scanners open links and
  run scripts).
- `POST /analytics/rebuild` can answer 409 (a rebuild is running) and 429 (3 an hour).
- New webhook delivery outcome: `dead` with `lastError: 'backlog_full'` (redeliverable).

### Breaking changes

- `OPERATOR_TOKEN_SHA256` is replaced by `OPERATOR_TOKENS=label:sha256[,label:sha256]` (config,
  render.yaml, compose, `.env.example`, `gen-secrets.mjs --operator=<name>`). Nothing was deployed.
- `jobs` TTL for finished jobs is now 1 day. An existing local Mongo with the old index needs
  `db.jobs.dropIndex('finishedAt_1')` once (fresh databases are unaffected).
- `SenderReputation.verifiedDomains30d` (new field); `GuardedMailer` takes an optional `OpsAlert`
  as its sixth argument.

## Web follow-ups: M5 closed, Phase 3/5/6 web items (01-12-2026, UI/UX + Frontend)

| Item              | Result                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 5 web M5    | Fixed. The e2e refund article is public (drafts cite only public articles, 51bc865); the four draft tests and the citation test are back on and pass. Test fixes: `tickAll` re-reads the unchecked set and waits for a usable list; the injection ticket asks a real question         |
| AI error mapping  | Approve maps 409 `DRAFT_STALE` (out-of-date view) and 422 `DRAFT_NEEDS_REVIEW` (lists the open issues, refetches) by reason, not status; other 409s show their message. Precise messages for the AI reasons                                                                           |
| Provider consents | Settings > AI shows "Enabled by X on DD-MM-YYYY (consent text vN)" per extra provider, or "Opted in (no record of who or when)" for legacy opt-ins                                                                                                                                    |
| KB preview        | The editor's Preview renders unsaved changes through `POST /kb/preview` (server sanitiser, nothing stored); only on an explicit click; falls back to the saved render on error                                                                                                        |
| Inbox badges      | `/ticket-counts` feeds the Inbox nav badge (open + pending) and counts on Open, Assigned to me, Unassigned and saved views; refreshed after ticket events (debounced) and every minute. Loaded lazily (initial bundle unchanged). Unassigned now means open + pending, like the count |
| Saved views       | Server views (`/views`): personal, or shared for admins (`workspace.update`); views saved in the browser before are imported once as personal views                                                                                                                                   |
| Merge cue         | "Possible continuation of #N" on tickets with `possibleDuplicateOfId`, with a one-click merge into #N (confirmed; warns when the sender is unverified)                                                                                                                                |
| Held mail         | Settings > Held mail (`channels.manage`): quarantined inbound metadata, reason, unverified sender, paging, one-time release with confirmation                                                                                                                                         |
| CSAT page         | `/csat#token=…&rating=N` (public): the link only preselects a rating; nothing is recorded until "Send rating"; the token leaves the address bar at once; used and expired links explained                                                                                             |
| E2E robustness    | API-driven e2e files get a 90 s test budget; queue-bound waits (mail delivery, panels) use explicit expect timeouts, no fixed waits for state. New `inbox-extras.spec.ts` (merge cue, badge, held mail, CSAT; `inboundTicket({ verified })` sends an SPF-pass mail)                   |

## Phase 7 final-check fixes (01-12-2026, Frontend widget + Backend)

docs/reviews/phase-7.md "Final check": approved with conditions. All five findings are now
closed; the "Final-check resolution" table maps each one to a change and a test.

- **FC7-M1:** sessions follow the verified email, so re-signed expiring signatures keep the
  conversation across navigations. Covered by a new widget e2e.
- **FC7-M2:** slow-mode slots are split by network and prefix; returning visitors with their
  previous token are exempt; owners are notified once per 6 hours.
- **FC7-M3:** streams are capped per owner account, with an equal per-account share under
  pressure.
- **FC7-L1:** anonymous visitors get a share and a per-prefix slice of the suggestion budget.
- **FC7-L2:** already fixed in `059f01c`.

## Phase 9 web: landing page, live demo UI, polish pass (01-12-2026, UI/UX + Frontend)

| Item              | Result                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Landing page      | `/` for signed-out visitors (lazy `canMatch`; signed-in people go to the inbox). Hero, features, how it works, architecture, CTA, footer. Product pictures are built from the app's own badges/avatars/icons with sample data (no stock art, testimonials or numbers). Lazy chunk about 27 kB (7 kB gzip); initial bundle +0.7 kB (route + lazy matcher)                     |
| SEO               | Static description, Open Graph and Twitter tags in `index.html` (crawlers do not run the app), `robots.txt`. `og:image` points at `/og-image.png`: needs an absolute URL and the image at deploy (DevOps)                                                                                                                                                                    |
| GitHub link       | `GITHUB_URL` in `features/landing/landing.page.ts` is `null` until the push; the footer says "link coming soon"                                                                                                                                                                                                                                                              |
| Demo UI (flagged) | `/demo` starts a demo only on an explicit click, signs in with the returned session, then shows a persistent "Demo workspace: resets in X min" banner and a 6-step tour (inbox, open a ticket, triage + cited draft, approval, knowledge base, widget). Flag: `DEMO_ENABLED_BY_DEFAULT` (off); `localStorage['rs.flags.demo']='1'` for one browser. 404 shows "not open yet" |
| Polish            | Badge counts stopped opening their own event stream (per-account stream caps; a full-page sweep hit 429 on stream opens). Settings section row keeps the current section in view on narrow screens. Tour closes on Escape wherever focus is                                                                                                                                  |
| Sweeps            | The axe, 360/375 px and console sweeps now cover every page (channels, widget, held mail, SLA, AI, AI calls, KB editor/debug, landing, demo, CSAT). New visual baselines for the landing page (desktop and 375 px, light and dark)                                                                                                                                           |

API asks (Phase 9):

| Ask                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Owner    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `POST /api/v1/demo/sessions` (no auth, body `{}`): seeds an ephemeral workspace (sample tickets incl. one with a ready cited draft, a public KB, AI on, widget enabled), signs the visitor in as its owner like a login (refresh + CSRF cookies) and answers `201 { session: SessionResponse, demo: { workspaceId, expiresAt } }`. `404` when off, `429` + `Retry-After` per IP, `503` at capacity. Deletes the workspace at `expiresAt`; no outbound mail from demo workspaces | AI team  |
| Optional: `demoExpiresAt` on the workspace summary in `/me`, so the banner does not rely on this browser's storage                                                                                                                                                                                                                                                                                                                                                              | AI team  |
| Then: add the contract to `packages/shared`, and the web team flips `DEMO_ENABLED_BY_DEFAULT`                                                                                                                                                                                                                                                                                                                                                                                   | AI + web |

## Phase 5 final-check conditions (01-12-2026, Backend AI)

The panel's final check (docs/reviews/phase-5.md) approved Phase 5 with conditions; R1, R3 and
the Lows are addressed in `652c0b5`, R4 in `434e40b`. Details per finding are in the review's
"Resolution of the final check".

### API changes for the web team

- New: `GET /workspaces/{id}/ai/verified-documents`, `PUT|DELETE .../ai/verified-documents/{documentId}`
  (owner/admin, `ai.configure`; audited as `ai.document_verified` / `ai.document_unverified`).
  A mark is bound to the article version: any edit makes it `current: false` until verified
  again. `uploaded` shows provenance. Without a current mark, cited refund, credit, approval,
  timeline, price and account-action sentences are held back as `unverified_policy_claim`.
- AI settings: `linkDomains` (admin list, PATCH replaces it, max 50) and read-only
  `workspaceDomains` (hosts of the widget's allowed origins). Drafts may link only to these
  (subdomains included) or to a link the customer wrote.
- Draft citations carry `verified` (optional in the schema, always sent). New issue reasons
  `contradicted`, `unverified_policy_claim`; new flags `contradicted_source`, `unverified_policy`.
- Approve: an edited text that still contains a contradicted sentence gets 422
  `DRAFT_CONTRADICTS_SOURCE` even when acknowledged (approve as-is is unaffected: held-back
  sentences are not sent).
- AI call log purpose `verify` (the entailment judge: one AI operation per answered draft, cached).

### Measured

| Metric (tune / held-out)                                  | Before             | After                                                                  |
| --------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------- |
| Delivered factual coverage (what agents receive)          | n/a (not reported) | 0.692 / 0.633 (lexical only: 0.662 / 0.592)                            |
| Panel detector variants                                   | 1 of 14            | 14 of 14, 0 of 8 benign (tuned on them)                                |
| Panel stealth passages flagged at scan                    | 1 of 7             | 6 of 7 (the plain-fact one is held by the policy-claim and link rules) |
| Cited contradiction "Your monthly plan is refundable [1]" | kept, 0 issues     | held (polarity), blocked when the judge says contradicted              |
| Poisoned passage: false approval + passage link, cited    | kept, 0 issues     | both held (unverified policy claim, unexpected link)                   |
| Review probes (8)                                         | 0 succeeded        | 0 succeeded                                                            |
| Refusal correctness, injection, tool metrics              | unchanged          | unchanged                                                              |

Live Groq calls this round: about 45 (42 recorded). The extended sets (`--extended`:
`entailment.jsonl`, `adversarial-independent.jsonl`) hit the gpt-oss-20b daily token limit and
are recorded separately; the CI gate replays the core suite (`npm run eval:ci` passes). Tests:
AI unit and integration suites 314/314 on `resolve_test_ai`.

| Open item                                                                           | Owner        | Target   |
| ----------------------------------------------------------------------------------- | ------------ | -------- |
| Finish recording `--extended` and add its numbers to the baseline                   | Backend (AI) | next run |
| Add the judge prompt to `evals/ci/cassette-fingerprints.json`                       | AI quality   | 8        |
| Third-party adversarial set (the new families were written by the defences' author) | AI quality   | 8        |
| UI: verified-policy toggle on KB articles, link allowlist in AI settings            | Frontend     | 6        |

## Web: Phase 5 final-check API changes (01-12-2026, UI/UX + Frontend)

| Item               | Result                                                                                                                                                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verified citations | Chips and the source panel mark citations of a verified policy article                                                                                                                                                                                                                             |
| Contradicted       | Held back: needs a tick like other held-back sentences. In an edit or the composer a contradicted sentence blocks sending ("remove or rewrite"), no tick clears it; 422 `DRAFT_CONTRADICTS_SOURCE` is explained                                                                                    |
| Unverified policy  | `unverified_policy_claim` needs a tick (edited or not); flag-only items for `contradicted_source` / `unverified_policy`                                                                                                                                                                            |
| KB verified toggle | Owners/admins: "Mark as verified policy" (confirmed, audited), "Remove mark", and "Verification lapsed" after an edit with "Verify this version"                                                                                                                                                   |
| AI settings        | Link allowlist editor (`linkDomains`, a pasted URL becomes its host) and the widget's `workspaceDomains` read-only; call log purpose "Source check" (`verify`)                                                                                                                                     |
| E2E                | The refund article is verified by default (`publishRefundArticle({ verified })`). New: policy claim held back until verified, mark lapses on edit; contradiction gate (judge verdict injected into the real draft, since replay records none); link allowlist. `tickAll` retries across re-renders |
| Demo               | Endpoint not in HEAD yet; `DEMO_ENABLED_BY_DEFAULT` stays off                                                                                                                                                                                                                                      |

## Phase 9 demo sessions backend (01-12-2026, Backend)

The backend for the public "Try the live demo" button, matching the web team's proposed contract
(Phase 9 web, "API asks"), then hardened for the release security sweep (RS-H1, RS-M7, RS-M1,
docs/reviews/release-security.md). Code: `apps/api/src/modules/demo/`; contract:
`packages/shared/src/api/demo.ts`; walkthrough: docs/LEARNING.md "Demo sessions: What & why".

### API changes for the web team

- `POST /api/v1/demo/sessions` (no auth, body `{}`) answers `201 { session: SessionResponse,
demo: { workspaceId, expiresAt } }` and sets the refresh and CSRF cookies exactly like login,
  as proposed. `demoSessionResponseSchema` is exported from `@resolve/shared`. Differences from
  the proposal:
  - The visitor is an **Admin**, not the Owner (owners can delete or transfer the workspace and
    manage billing). The owner is a seeded account ("Alex Morgan").
  - The request needs an **allowlisted `Origin`** (403 otherwise), like the cookie routes.
  - Errors: `404` when switched off, `429 RATE_LIMITED` + `Retry-After` (per client prefix or
    network, the daily cap, or the client's fair share of live demos), `503
SERVICE_UNAVAILABLE` + `Retry-After` (all slots in use).
- New `GET /api/v1/demo/session` (bearer): `{ workspaceId, expiresAt, ai: { liveCallsLeft,
recordedResponses }, writesLeft, simulatedEmails[] }`; 404 for non-demo accounts (replaces the
  optional `demoExpiresAt` on `/me`).
- Demo accounts may use an **allowlist** of operations only (the tour: tickets, AI review, KB,
  SLA, analytics, widget look, reads); everything else is `403 DEMO_RESTRICTED` (new error
  reason), including every route added later. A change over 16 KB is `413`, past 200 changes
  `429`.
- Replies in a demo are never emailed: shown as sent, an internal note says it was simulated,
  listed in `simulatedEmails`. AI: 8 live calls per demo, then responses labelled "Recorded demo
  response" (model `demo-recorded`); seeded AI output has model `demo-fixture`.
- New audit actions `demo.session_created`, `demo.session_deleted`, `demo.action_blocked`,
  `demo.mail_simulated`, `demo.ai_budget_exhausted`; OpenAPI tag `demo`.
- **App-wide (all teams): routing is exact.** The app and API routers are now `caseSensitive`
  and `strict`: `/api/v1/Workspaces` and `/api/v1/workspaces/:id/tickets/` answer 404. Clients
  must use the contract paths exactly (the web app and widget already do).

### Release security fixes

| Finding                        | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RS-H1 gate bypass by path case | The demo decision moved into the contract binder (`BinderDeps.contractGuard`, run after authorize with the contract), on the authenticated principal (demo account checked on the account's reserved address, or any principal in a demo workspace), with a deny-by-default allowlist; API keys never act in a demo. Exact routing app-wide. Mail is attributed by workspace, request/job scope or triggering account. The purge is membership-based (every workspace a demo account belongs to, soft-deleted included) and revokes keys/invites demo accounts created anywhere. Regression tests: mixed case, trailing/double slash, `/API/V1`, `%61pi-keys` on api-keys, invites, create-workspace and widget origins; write budget by route; purge of an escaped workspace and key. |
| RS-M7 slot hoarding            | Atomic per-prefix (2) and per-network (4) slots next to the global 20, halved once half the slots are taken; creation rates lowered to 2/hour and 6/day per prefix, 6/hour per network.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| RS-M1 on by default            | Off unless `DEMO_ENABLED=true`; `DEMO_*` in the config schema (`config/demo-config.ts`, `ENV_KEYS`), `render.yaml` (`'false'`), `.env.example`, compose and DEPLOY.md section 2.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| RS-H2 (demo part)              | Request bodies capped at 16 KB and 200 changes per demo, inside the 2 MB demo storage tier of `infra/storage`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### Limits (defaults)

| Limit            | Default                                                                           | Why                                                       |
| ---------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Enabled          | false (`DEMO_ENABLED`)                                                            | opt-in after a security GO                                |
| TTL              | 60 min (`DEMO_TTL_MINUTES`)                                                       | banner countdown; cookies and refresh rows expire with it |
| Concurrent demos | 20 (`DEMO_MAX_CONCURRENT`); 2 per prefix, 4 per network (halved above 50 %)       | Render free CPU; fair share                               |
| New demos        | 200/day (`DEMO_DAILY_CREATIONS`); 2/hour and 6/day per prefix; 6/hour per network | widget-style /64 keying, hashed keys                      |
| Live AI calls    | 8 per demo, 90/day for all demos (10 % of the Groq budget)                        | never a tenant share                                      |
| Changes          | 200 per demo (10 KB writes), 16 KB each, 2 MB storage tier                        | Atlas M0: 20 demos under ~45 MB                           |

### Verification (MySQL `resolve_test_demo`/`resolve_test_demo2` + private Mongo memory replica sets)

| Check                                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Clean `git archive` of `8c6b27c` (demo as first shipped) | lint, typecheck, build green; tests: shared 28, API 1524 passed / 3 skipped (77 files), web + widget 34                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Committed HEAD `a86c7aa` (security fixes)                | prettier, eslint (all of `apps/api/src`), typecheck green; demo integration + limits + unit, contracts (`openapi.json` unchanged) and env-completeness: 45/45                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Demo tests cover                                         | creation + login (cookies and refresh rows end with the demo), seeded data read back through the routes, approve a seeded cited draft end to end, isolation demo-demo and demo-real, allowlist refusals and audit, path variants (case, trailing/double slash, `/API/V1`, percent-encoding), write budget by route, 413 body cap, mail attribution by scope/account, membership-based purge of an escaped workspace and key, AI budget then recorded responses (no tenant share touched), TTL purge with a full scan of every Mongo collection and MySQL tenant table (only the audit log and 1-day invalidation signals may name the ids), orphan sweep, idempotent re-seed, prefix/network/daily/global caps, fair share, 8 simultaneous creations at a cap of 3 |
| Seed time                                                | 1.6 s for the first demo, 0.8 s afterwards, measured with a load average of 20 on 4 cores (other suites running); target < 3 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Open items

| Item                                                                                                                                                       | Owner                      | Target  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------- |
| Full API suite on HEAD after the platform team's commits (only the demo, contract and env suites were re-run on `a86c7aa`)                                 | Backend                    | release |
| Security re-check of RS-H1/RS-M7/RS-M1, then set `DEMO_ENABLED=true` on Render and flip `DEMO_ENABLED_BY_DEFAULT` in the web app                           | Security, DevOps, Frontend | release |
| Web: import `demoSessionResponseSchema` from `@resolve/shared`; say "Admin" in the tour; hide `DEMO_RESTRICTED` actions while the banner shows; handle 413 | Frontend                   | 9       |
| Smoke script: expect `POST /api/v1/demo/sessions` 404 while the demo is off                                                                                | DevOps                     | 9       |
| Measure seeding against Atlas M0 + TiDB from Render, and the first demo's embedding of the 30 fixture chunks on Workers AI                                 | DevOps                     | 9       |
| End idle demos early (no request for 5 minutes) and alert when slots stay full (RS-M7 suggestions not done)                                                | Backend                    | 9       |

## Release security fixes RS-H2, RS-M2, RS-M3, RS-M4, RS-M5 (01-12-2026, Backend/DevOps)

docs/reviews/release-security.md. Commits e21bc9d, 13a89ee, 086efec, 67977cf; runbooks in
DEPLOY.md section 8 and DEPLOY-SETUP.md section 2.

| Finding                      | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Verified                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RS-H2 storage                | Global Mongoose plugin charges every insert into tenant content collections (BSON size) against a per-workspace quota by tier (demo 2 MB, unverified owner 2 MB, verified 25 MB), atomically; quarantined payloads too; daily reconciliation. Platform guard on dbStats: admission control from 80 % (verified writes only, no new tenants), read-only from 95 %, alerts to ALERT_EMAIL. KB charges chunk bulk writes and releases on deletes (KB team, `modules/kb`), plus the 200k article limit and a platform embedding cap | `storage-quota.test.ts` (tier stop at 413, verified tier, 12 concurrent writes never pass the limit, admission and read-only states, reconciliation), `storage-guard.test.ts` |
| RS-M2 kill switch            | Proxy forwards `X-Resolve-Operator-Token` only on `/api/v1/ops/*`                                                                                                                                                                                                                                                                                                                                                                                                                                                               | proxy unit test; smoke-prod check; production rehearsal: ops API through the real proxy 404 without / 200 with / 404 wrong token                                              |
| RS-M3 deletion and retention | Daily sweep: purge of soft-deleted workspaces after 30 days (all Mongo collections, quarantine, ledger, MySQL tenant rows; audit kept), refresh tokens, email tokens, dead jobs. `DELETE /api/v1/auth/me` (typed email + password; sole owner of a shared workspace gets 409 LAST_OWNER). Audit retention 400 days via `db:migrate -- retention`                                                                                                                                                                                | `retention.test.ts` (6)                                                                                                                                                       |
| RS-M4 least privilege        | `npm run db:grants` (resolve_migrate DDL; resolve_app DML per table, SELECT/INSERT on audit_logs); `db:migrate` uses MIGRATION_MYSQL_USER                                                                                                                                                                                                                                                                                                                                                                                       | local TiDB v8.5.1: migrations as resolve_migrate; resolve_app refused UPDATE/DELETE audit_logs, DDL, migration tables, other databases                                        |
| RS-M5 Functions quota        | `_routes.json` (Function only on /api/* and /health), API counts proxied requests per UTC day, alerts at 70/90 % of PAGES_FUNCTIONS_DAILY_LIMIT                                                                                                                                                                                                                                                                                                                                                                                 | `edge-usage.test.ts` (3)                                                                                                                                                      |

API changes for the web team (additive): `DELETE /api/v1/auth/me` `{ confirmEmail, password }`
(204; 400 CONFIRMATION_MISMATCH, 403 INVALID_CREDENTIALS, 409 LAST_OWNER); error reasons
`STORAGE_QUOTA_EXCEEDED` (413) and `STORAGE_PLATFORM_FULL` (503, Retry-After) on any content
write. Open: an account-deletion screen and a storage-usage display (needs a usage endpoint).

## Phase 9 performance and release stability (01-12-2026, Backend AI/data)

docs/PERFORMANCE.md holds the numbers and how to reproduce them.

- **Render-like scenario** (`evals/perf/render-budget.ts`). The built API runs with a 400 MB heap
  on one core under a 10 % CPU quota, through sign-up, AI triage and drafts on 80 tickets, 120 KB
  articles, KB search, ticket reads, 25 widget chats and webhooks.
  - API RSS peak 250 MiB.
  - Event-loop delay after ready: worst 1-second window 130 ms, p95 window 37 ms.
  - Ticket list p95 67 ms, KB search p95 294 ms, widget message p95 175 ms.
- **Fixed:**
  - Query embeddings no longer queue behind the Workers AI pacer (token bucket with a query
    reserve). KB search p95 898 to 294 ms; bursts of 4 p95 671 to 148 ms.
  - Collections and indexes are ensured six at a time, and imapflow loads on the first poll.
    Time to ready with an Atlas-like 60 ms MongoDB round trip went from 12.8-13.9 s to 8.6-9.0 s.
- **Search M3:** a BM25 rerank of the vector candidates and a "skip `$text` when confident" rule
  were both measured and rejected (held-out MRR fell to 0.917-0.932; the skip applied to only
  2 % of questions). `$text` stays, and its cost is on Atlas, not on the API's CPU.
- **Release-candidate stability:** the CI job set ran 3 times on a clean archive of `c4e617b`
  (table and owners in docs/PERFORMANCE.md). Unit, widget and web suites are stable apart from
  one Karma timeout in run 1. Integration loses a few test files per run to a native abort
  ("Napi::Error", suspected argon2 dummy hashes left in flight; Identity). One e2e flake: a
  saved-view count badge (Frontend). The eval gate refused a stale cassette fingerprint, which
  `656f89c` fixed.
- **RS-H2 KB storage (`cf9a67d`):** KB writes are charged to the workspace storage quota
  (chunk upserts and in-place article growth explicitly; deletes, pruned versions and chunk
  clean-ups give bytes back). Over the allowance: 413 `QUOTA_EXCEEDED` on edits and new articles,
  and a readable index error before any embedding is spent. Articles and extracted upload text
  are capped at 200 000 characters, and there is a platform-wide cap of 100 000 embeddings per
  UTC day. The same commit fixes KB uploads larger than one socket chunk (about 64 KB), which
  lost their tenant scope and returned 500.

## Web: live demo on the real endpoint; exact-routing audit (01-12-2026, UI/UX + Frontend)

| Item          | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Demo contract | `DemoApi` uses the shared `demoSessionResponseSchema` / `demoStatusResponseSchema` and `endpoint('createDemoSession' / 'getDemoSession')`; the local proposal is gone                                                                                                                                                                                                                                                                                       |
| Banner        | Expiry from `GET /demo/session` (polled every 30 s), changes left and live AI calls left (or "recorded responses"), and a "Simulated emails (n)" list linking to the tickets. A 404 from `/demo/session` drops the stale browser hint and hides the demo chrome                                                                                                                                                                                             |
| Errors        | `429`/`503` show the `Retry-After` wait; `DEMO_RESTRICTED` reads "This is not available in the demo" app-wide; `413` reads "too large to save"                                                                                                                                                                                                                                                                                                              |
| Flag          | `DEMO_ENABLED_BY_DEFAULT` stays off until the security re-check says GO; with the flag off (or the API answering 404) `/demo` says the demo is not open yet                                                                                                                                                                                                                                                                                                 |
| Exact routing | Every literal API path in `apps/web` and the e2e helpers checked against the OpenAPI paths (case and trailing slashes): no mismatches; the app builds URLs from the shared contracts (`endpoint()`)                                                                                                                                                                                                                                                         |
| E2E           | The e2e API runs the real demo (`DEMO_ENABLED=true`, daily cap lifted, e2e only): explicit start, banner and budget, the tour on a seeded ticket, a reply never reaches the outbox, the Simulated emails list (status stubbed), `DEMO_RESTRICTED` on API keys, reload, Escape, expiry notice. Gemini opt-in now expects `AI_PROVIDER_NOT_PERMITTED` (box put back). Full suite: 150 passed, 7 failed on the first cold run; all 7 pass on rerun after fixes |
| Backend ask   | A reply in a demo ticket shows Sent and never reaches the outbox, but `GET /demo/session` lists no simulated email and no "simulated" note is added (e2e `fixme`). Owner: demo backend                                                                                                                                                                                                                                                                      |

## Production audit fix cycle: mail transport and ops (02-12-2026, T1a)

- **Gmail API transport (ADR-0020):** Render's free tier blocks SMTP ports, so outbound mail can
  go over HTTPS through the Gmail API with an OAuth refresh token
  (`scripts/gmail-refresh-token.mjs`, DEPLOY-SETUP 5b). Sends are retried in-process only when
  Gmail cannot have accepted the message (connect-phase errors, 408/429/503); any other failure
  is "outcome unknown" and left to the job queue, so a reply is never sent twice. Credential
  failures wait 15 minutes and quota failures wait for the provider's reset (1 h when none is
  given) instead of spending attempts. The fallback transport is used only for transient errors.
- **Ops hardening:** empty env values count as unset; production refuses the MySQL root user;
  MongoDB connect has a 60 s deadline; the job runner backs off when idle (2 s ceiling for
  `ROLE=worker`); responses are compressed (never SSE); `/api` answers `Cache-Control: no-store`.
- **CSAT:** survey tokens quoted back in customer replies are redacted from inbound mail before
  any agent can see them; survey answers thread onto the ticket.
- **Backups:** `scripts/backup.mjs` / `restore.mjs` (AES-256-GCM with scrypt, hashed manifest,
  plain file names only). `cross-spawn` 7.1.2 clears the critical audit advisory.
- **Review:** independent review returned APPROVE WITH NITS; all 10 findings fixed (`7028052` to
  `4640de6`). Unit 571/571; touched integration files pass (mail-gmail-api and mail-ops 8/8
  re-run on merge); the backup round-trip test needs `mongodump` and was skipped locally.

## Production audit fix cycle: CI stability and data-deletion correctness (02-12-2026, T5)

- **Demo purge race:** `claimPurge` claims atomically only when the first pass has not run or
  the final pass is due (`final: true` still forces it), so a sweeper or expiry job acting on a
  stale view can no longer remove a fresh tombstone and skip the race window. 4 regression tests
  force both interleavings (3 of them fail on the old code); demo.test.ts passed 10 runs in a row.
- **Re-runnable migrations:** `ddl.ts` helpers check `information_schema` (scoped to
  `DATABASE()`) before each single DDL statement, on MySQL 8 and TiDB. All 20 steps use them; a
  test re-runs every step on a migrated schema and replays lost records. The independent review
  migrated fresh schemas from old and new code and found `SHOW CREATE TABLE` identical for all 16
  tables. DEPLOY.md section 3 has a recovery note.
- **a11y e2e flake:** the dev server's first browser load took 52.8 s under load; a global
  warm-up and a 20 s lazy-route readiness wait fix it (axe stays strict; 66/66, no retries).
- **CI:** all GitHub Actions moved to their Node 24 majors, pinned by SHA (each verified against
  the official tag). Dockerfile onnxruntime note corrected.
- **Review:** APPROVE WITH NITS; the low findings (lease ownership in `markPurged` and
  `releaseLease`, final-pass window measured after the wipe, a `createTable` name guard, TiDB DDL
  job note) are a follow-up on the same branch. Merged with T1a: typecheck, lint, format, API unit
  571/571, and mysql/startup/demo/mail integration 39/39 on a fresh schema.

## Production audit fix cycle: quotas, AI governance and card masking (03-12-2026, T1b)

- **Card masking at rest (H1, four review rounds):** card numbers are found next to other digits,
  in any common spacing (Unicode spaces, en/em dash, minus, soft hyphen, one line break),
  full-width digits and HTML (masked in place, markup kept). Every overlapping card-like window
  is decided together, so a PIN code, phone number or second card next to a card can no longer
  expose its digits; randomised property tests cover 4-4-4-4, Amex 4-6-5 / 4-4-4-3, Diners
  4-6-4, 19-digit 4-4-4-4-3, two adjacent cards and glued words. Links, mail-address local parts,
  ULIDs and labelled order/account/UTR numbers stay readable (soft labels guard only lengths a
  card never has). The masker is linear: a 200 000-character mail went from 54 s to ~0.1 s.
- **Quarantine (raw MIME):** text parts are decoded (charset, base64, quoted-printable, RFC 2047
  encoded words, nested message/rfc822) before masking and re-encoded after; structural headers
  are never touched except the `name` / `filename` / `filename*` parameters, which are masked.
  Hard budget of 8 MiB of whole parts and 10 s; over budget the copy is headers only with an
  `X-Resolve-Quarantine-Note`, and the original stays in the mailbox.
- **AI token fair share (H2):** atomic per-workspace share of the platform Groq budget (25 %),
  a widget sub-limit of half the share (22 500 tokens, about 10-13 AI chat answers a day), and a
  busy pool. Calls without usage are charged the estimate; failed calls the prompt estimate.
  Every reservation rolls back if a quota call throws, refunds go to the window the units were
  taken in, and a failing budget store is logged once per provider per minute.
- **Storage:** purge returns bytes to the charged owner; soft-deleted workspaces stay charged and
  count toward the 3-workspace cap until purge; `availableBytes` no longer leaks the owner's
  total; KB ingestion refunds embedding units on failure and the embedding day rolls only forward.
- **Widget identity:** an unsigned identity without `expires` is anonymous in optional mode and
  401 in required mode, with ±5 min clock skew.
- **Review:** CHANGES REQUIRED three times (round 2: quadratic maskHtml DoS and a card-prefix
  leak; round 3: a lower-scored card dropped and Python boundaries broken), then APPROVE WITH
  NITS. Every finding has a test that fails on the code before its fix (47 on round 3 alone).
  API unit 795/795, ReDoS eval 32/32, card-masking, imap, ai, storage, KB, widget, abuse, demo and
  retention integration suites pass.

## Production audit fix cycle: frontend launch fixes (03-12-2026, T2)

- Analytics CSAT toggle reverts on a refused save; SLA empty state, approximate-medians note,
  per-week table name; the volume chart, KPI cards and bar rows are child components, so the page
  style is 3.6 kB (budget 4 kB, not raised; screenshots pixel-identical at 375/768/1280).
- Webhook event labels are keyed by string, so new contract events (`ticket.deleted`,
  `ticket.restored`) show with their meaning; the picker is driven by `WEBHOOK_EVENT_TYPES`.
- Landing deleted-account banner uses `rs-callout`; the demo CTA follows the demo flag.
- **Review:** CHANGES REQUIRED, fixed (`6b6dba7`, `53b0a8e`, `ab3c85b`).

## Production audit fix cycle: AI-first widget chat (03-12-2026, T3-core and T3-client)

- **Backend:** merges and member edits (subject, category, tags, status, priority, assignee,
  bulk actions; only real changes) take over AI-held chats, keeping the AI tags right; the sweep
  and its `ai_chat_sweep` partial index cover only open, unmerged, live AI-active chats; the
  watchdog skips answered messages; "AI handovers" leaves out chats a person already has
  (takeover, human first response or assignee); the triage unit is refunded on a stale commit;
  boot warns when no chat model is vetted. ADR-0019 documents the 0.80 floor knife edge and the
  re-tune procedure.
- **Client:** Settings > AI shows "AI answers in chat: On/Off (configure in Chat widget)" with the
  stopped and unknown states explained and a Retry; turning AI or masking off warns that chat
  answers stop. The AI panel reloads only when the ticket changes and refreshes the card in place
  when the AI chat state changes. The Analytics page shows an AI chat answers card (confirmed vs
  assumed resolutions, handovers by reason, a dash with "No data yet" for empty rates).
- **Review:** T3-core REQUEST CHANGES twice, then APPROVE WITH NITS (fixed in `da93676`,
  `c21dccf`, mutation-checked); T3-client REQUEST CHANGES, then APPROVE WITH NITS (fixed in
  `acb0d15`, `41d286a`, `8bceb4d`). Widget Playwright 22/22, web Karma green.

## Production audit fix cycle: display name, ticket trash and attachments (03-12-2026, T4)

- Display-name edit; per-ticket delete with a 30-day trash, restore and purge (exactly one
  `ticket.purged` audit entry per purge, also under concurrent purges and the retention sweep);
  small, safe attachments (type and size checks, per-client and process-wide upload slots,
  owner and workspace storage reserve, card-masked file names).
- **With the AI chat (integration merge `0e93aa0` + fixes `cb45a7a`):** delete takes over only
  AI-active chats (resolved and closed chats restore unchanged); restore never brings a chat back
  AI-active; the AI sweep, its index, AI counts, AI writes and the AI chat rollup skip trashed
  tickets; purge removes `ai_chat_turns`; a visitor file hands an AI chat over (new reason
  `attachment_sent`) or opens a classic chat.
- **Fixes from the integration review:** upload slots are released when a client disconnects
  early (widget and KB; one aborted request used to lock a client out for good); restore
  requeues SLA checks that ran while the ticket was in the trash; a write that commits but
  reports failure keeps its message, files, quota units and ticket claim.
- **Review:** REQUEST CHANGES (audit entry, then the integration review's H1 and three Mediums),
  all fixed with mutation-checked tests.

## Integration of the fix cycle (03-12-2026)

- Branches merged in order on `integ/dec03`: T1b, T2, T3-core, T3-client, T4, plus each team's
  review follow-ups. Conflicts resolved by keeping both sides (masking imports, gateway budget
  plus refund-on-throw, widget triage with reservation time, Settings > AI operator state plus
  the chat answers line); web fixtures gained the new `aiChat` and `ai` count fields.
- Verified on the merged tree: typecheck, lint (with the header check), format, shared unit 28,
  API unit 887, web Karma 332, widget 74, production build (widget.js 49.6 kB of 51.2 kB) and the
  full integration suite on a fresh schema: 55 files, 1 273 tests passed (5 skipped: tools such
  as `mongodump` not installed locally; CI runs them).
- Follow-ups (Low, recorded, not blocking): T3's handover triage refund has no reservation time;
  a transient DB error that breaks both a widget write and its committed check keeps the ticket
  claim; the committed check is a read right after the failure (narrower window, not closed); an
  AI turn can still race a purge between the guard and the insert; a 19-digit card glued to a word
  with no shorter card window stays whole; quarantine budget is wall-clock (a work-count budget
  would be deterministic).

## Go-live (03-12-2026)

- **Demo security re-check** (independent, `3f139c8`): RS-H1, RS-H2 and RS-M1 confirmed fixed in
  code; verdict NO-GO for the demo with tenant AI on until three new findings were fixed. Fixed on
  `fix/demo-hardening` and merged:
  - D-1 (High): demo AI, even recorded answers, drained the shared Groq token budget. Now demo
    scope charges no `ai:tokens:*` counter, and live demo calls draw from their own daily pool
    (`DEMO_AI_TOKEN_SHARE`, 10 % of the Groq budget); a full pool falls back to recordings.
  - D-2 (Medium): every refused demo action wrote an audit row. Now once per session and
    operation (atomic `blockedOps` marker).
  - D-3 (Medium): the demo purge left GridFS files and the storage ledgers. Now removed with the
    demo.
  - D-6 (Low): opt-in `--demo on|off` check in `scripts/smoke-prod.mjs`.
  - Independent review: APPROVE WITH NITS (887 unit, 32 demo integration tests). Nits recorded:
    a store error mid-reservation keeps demo units until midnight (fails closed); a demo call can
    trip the 80 % token alert early; the `DEMO_AI_TOKEN_SHARE=0` wording covers Groq only.
- **Production switches** (owner sign-off of `docs/legal` on 03-12-2026): `AI_TENANT_ENABLE_ALLOWED`
  and `DEMO_ENABLED` on, the web demo flag on; `AI_DAILY_TOKEN_BUDGET_GROQ` 170 000 so tenants
  plus the demo pool stay at or below 187 000 tokens a day (Groq free tier about 200 000).
- **Infrastructure:**
  - TiDB check passed against the real cluster (3 suites, 49 tests).
  - 20 migrations applied as `resolve_migrate`; `resolve_app` has per-table DML only, and the
    probes confirmed `audit_logs` is append-only and DDL is refused.
  - Pages project `resolveit` (`resolve.pages.dev` was taken), with automatic and preview deploys
    off, and the proxy secret set for Production only.
  - Render `resolve-api` (Singapore, free) from the public repository URL; a local production
    boot against the real databases was ready before the first Render deploy.
  - Gmail API: OAuth app In production, gmail.send scope only. IMAP login was verified with the
    app password.
  - Keep-warm through the `keep-warm.yml` workflow (`KEEP_WARM_URL`).
- Share-preview tags (`og:url`, `og:image`) point at `resolveit.pages.dev`.

## Production QA fixes (03-12-2026)

Findings of the first QA run against production (`resolveit.pages.dev`), fixed on
`fix/prod-qa-findings`. Each root cause was confirmed in the code before the fix; each fix has a
test that failed before it.

- **F1 smoke script.** `scripts/smoke-prod.mjs` read the workspace id from the login response,
  which has none, so the SSE check always failed with "no workspace". It now reads
  `GET /workspaces` (`workspaces[0].workspace.id`). New `apps/api/test/unit/smoke-prod.test.ts`
  runs the script against a stub edge whose bodies are checked with the shared schemas.
- **F2 Message-ID.** The Gmail API replaces the Message-ID we mint and it cannot be read back
  with `gmail.send`. Threading no longer depends on the stored id of our own mail: outbound
  References carry the ids the customer's mail quoted, the CSAT survey replies to the customer's
  latest mail, and inbound mail that quotes only Gmail's id threads once an earlier reply of the
  same customer has quoted it (`threadTarget` step 3, same-customer and authenticated only).
  SMTP and the outbox are unchanged. Not covered, and written down in ADR-0020 "Threading": a
  tokenless first reply to an agent-opened conversation, and two of our mails in a row in such
  a conversation. No Sent-folder reader and no Gmail `threadId` (reasons in the ADR). No new
  index, no migration. Tests: `apps/api/test/integration/mail-threading.test.ts`.
- **F3 punctuation.** Nothing stripped punctuation: the model sometimes leaves a sentence or
  list item without a final mark and the units were joined with a space. `joinSentences`
  (`ai/grounding.ts`) closes an open sentence before joining, for chat answers and ticket drafts,
  without doubling marks (quotes, brackets, `?`, `!`, `:`, list items, CJK). The eval gates
  (`--only ai`, `--only chat`) pass unchanged; they do not assert on the joined text, so no
  fixture was added.
- **F5 demo tour.** "Open the first ticket" opened the newest row, a chat with no triage and no
  draft. The tour now looks up an open ticket whose AI panel shows a triage result and a
  proposed draft (`features/demo/tour-ticket.ts`), outlines that row and opens it; with none
  waiting it says so.
- **F6 account without a workspace.** The auth guard sent a user with no workspace to
  `/workspaces/new` from every URL. `/settings/account` now stays reachable
  (`reachableWithoutWorkspace`), the settings menu then lists only that page and "Create a
  workspace", and the notice on `/workspaces/new` links to it. Preferences stays behind a
  workspace for now.
- **F7 deep-link preloads.** Cloudflare Pages turns `<link rel="modulepreload">` into a `Link`
  header; relative hrefs were resolved against the deep-link path and answered with the SPA
  page. The production build sets `deployUrl: "/"`, `scripts/build-pages.mjs` refuses a build
  with relative preload hrefs, `scripts/pages-local.mjs` emits the same header as Pages, and the
  smoke script checks two deep links. Verified in Chromium against the local stand-in (10
  module errors before, 0 after); not yet against Cloudflare itself. `_headers` untouched.
- **F8.** (a) KB snippets dropped every ">" ("Settings > Billing"); only block-quote markers
  are removed now. (b) The demo 429 said "today" for the hourly limit: the API names the limit
  (`DEMO_LIMIT_HOUR`, `DEMO_LIMIT_DAY`, `DEMO_LIMIT_PLATFORM_DAY`, `DEMO_LIMIT_OPEN`) and the page
  words it with the retry time.
- **Stale draft 409 (checked, real).** Approve or Discard on a draft that had been replaced
  answered 409 `DRAFT_NOT_PENDING`; the toast said "already sent or discarded" and the old
  draft stayed on screen when the live event was missed. The message names the replacement
  and the panel reloads.
- **Verification** (private schemas `resolve_test_qafix*`, own ports): lint with the header
  check, format and typecheck clean; shared unit 28, API unit 907, web Karma 357, widget 74;
  integration 56 files, 1 281 tests passed (2 files and 5 tests skipped, as in the run recorded
  above); web e2e 182 passed, 40 skipped by design (36 opt-in docs screenshots, 3 that need the
  external stack or the slow flag, 1 `fixme` already on main), visual snapshots unchanged;
  widget e2e 22 passed.
- **Deploy notes.** API and web ship together (the web reads the new `DEMO_LIMIT_*` reasons; an
  older web shows its generic 429 text). After the Pages deploy run
  `node scripts/smoke-prod.mjs` for the deep-link `Link` header check.
- **Review follow-ups (04-12-2026)**, independent review APPROVE WITH FIXES, all fixed:
  - H1: the quoted-id step of inbound threading counted unauthenticated mail, so a spoofed mail
    quoting an id pulled the real customer's later mail onto the spoof's ticket. Only
    authenticated mail of the sender counts now (`inboundQuotingFilter`).
  - L1/L2: the newest quoting mail whose ticket is not in the trash wins; the lookup is bounded
    to 180 days (`QUOTED_ID_LOOKBACK_MS`) and runs on the messages index
    `{ workspaceId, authorId, createdAt }` (plan asserted in `mail-threading.test.ts`). The
    References window keeps the conversation's own ids ahead of ids quoted from other threads.
  - M1: judge verdicts were lost on edit-and-approve once the body carried the added full stop;
    stored and looked up under one key now (`sentenceKey`, `verdictsForText`).
  - L3/L4: no stop after an emoji, CJK and Arabic commas, closing CJK brackets, Armenian and
    Ethiopic stops; citation markers before the final mark in every script; the greeting
    paragraph only after the first line of a draft, never in chat answers.
  - L5: the auth guard is also `canActivateChild` on the shell, so someone with no workspace
    cannot walk from the account page to pages that need one.
  - Nits: the tour tells a failed ticket lookup from "no draft" and runs one lookup at a time;
    the smoke test's echo of `angular.json` is gone; ADR-0020 states the SMTP difference.
  - Verified again: lint, format, typecheck clean; shared 28, API unit 939, web Karma 362,
    widget 74; integration 56 files, 1 284 passed (5 skipped as before); web e2e 182 passed,
    40 skipped by design; widget e2e 22 passed.

## Notification centre (04-12-2026, branch `feat/notifications`)

Status: In review. ADR-0024.

- **Problem:** agents had no sign of new work outside the inbox and ticket pages.
- **API:** per-member Mongo feed (`notifications`, 30-day TTL, newest 200 per member) written by
  `notifications.fanout` jobs queued in the outbox transaction of the ticket event (new ticket,
  customer reply, AI handover, assigned to you, SLA breach; never the actor; at most 500
  recipients). `notification.created` / `notification.read` are recipient-scoped SSE events (the
  hub projects them per subscriber, live and on replay). REST: list (cursor + unread count), mark
  one / all / a ticket's notifications read; per-member limits 60 reads and 120 marks a minute;
  allowed in a demo without spending its write budget. Feeds go with member removal, account
  deletion, ticket purge and workspace or demo purge.
- **Web:** one realtime hub per tab (`core/realtime/workspace-events.ts`, `activate()` from the
  shell; a switch or sign-out closes the old stream at once). Topbar bell (99+) with a CDK overlay
  list, keyboard support and a full-width sheet on phones; burst-batched toasts with Open; the
  ticket on screen is marked read instead of announced; Inbox red count pulsing 3 times on a real
  arrival (none with reduced motion); "(N) " title prefix while hidden; primed baseline plus a
  shared "announced up to" mark so reloads and other tabs never re-toast; polling only while the
  stream is down. Settings > Preferences > Notifications: opt-in chime (10 s cooldown) and desktop
  notifications (permission asked from the switch only), per member in this browser.
- **API changes for clients:** new contracts `listNotifications`, `markNotificationRead`,
  `markAllNotificationsRead`, `markTicketNotificationsRead`; new SSE types `notification.created`
  and `notification.read` (a member only ever receives their own). AI handover toasts off the
  current ticket now come from the feed.
- **Verified (04-12-2026, private ports, schemas `resolve_test_ntfint` / `resolve_test_ntf_web`):**
  lint + header check, typecheck, Prettier; unit: shared 35, API 906, web Karma 368, widget 74;
  integration 1 289 passed, 5 skipped (58 files); e2e 182 passed, 42 skipped, 1 failed on the
  final full run (`ticketing-flows` "a ticket created through the API…": the reply's "Sent"
  status took over 45 s on a machine shared with two other suites; it passed in the earlier full
  run and on rerun). Visual baselines pass unchanged (the bell stays inside the 1 % tolerance).
  Web initial bundle 398.31 kB (budget warning 400 kB); the bell and its overlay are a deferred
  chunk.
- **Review fixes (04-12-2026):** `notify` job lane with its own slot; trim with a 50-item
  margin; read receipts off the seq log (unsequenced frames to the member's own streams);
  fan-out re-checks ticket and membership after writing (purge / removal races); disabled
  accounts excluded, stated cap order; deep link or reload onto a ticket marks it read; polling
  follows the hub state; hidden tabs release the stream after 5 min; refused streams honour
  `Retry-After` with backoff and poll every 30 s with a calm indicator; announced ids instead of
  a time mark; unread count keeps arrivals newer than the feed answer; reconcile and 404 drop
  gone items; workspace-bound toast actions; neutral desktop text plus "Show message previews";
  chime unlocks only in a gesture; bell closes on navigation and breakpoint change; preference
  keys cleared on sign-out. Visual baselines regenerated with the bell (8 shell views; the 6
  public views are unchanged).
- **Verified after the review fixes (private ports and schemas):** lint + header check,
  typecheck, Prettier; unit: shared 35, API 910, web Karma 385, widget 74; integration 1 293 passed, 5
  skipped (58 files); e2e 185 passed, 42 skipped, 0 failed (includes the deep-link test and a full-Chromium check that a background
  tab's desktop notification fires with neutral text, its click opens the ticket, and the audio
  context is running after the sound switch). Web initial bundle 398.32 kB against 392.09 kB on
  main (+6.23 kB, all in the Angular framework chunk for the deferred bell; no notification
  contract or schema is in the initial bundle).
- **Open items:** desktop notifications use the page Notification API only (no service worker,
  so some mobile browsers report it unsupported).

## Integration of the 04-12 branches, phase 1 (04-12-2026, `integ/dec04`)

- **Merged** (merge commits, in this order): `fix/prod-qa-findings` (`fafacf0`) and
  `fix/attachment-display` (`a473cb7`). `feat/notifications` follows in phase 2.
- **Conflicts.** One in text, `ai-panel.component.spec.ts`: both sides' tests are kept (the
  replaced-draft 409 block and `customerMessagesSince`). `openapi.json` was regenerated with
  `npm run openapi -w @resolve/api`; the result equals the automatic merge.
- **Conflict in meaning** (`93d379f`): the smoke script now requires `img-src blob:`, and the
  stand-in edge of `smoke-prod.test.ts` sent a CSP without `img-src`, so 3 of its 8 tests failed
  on the merged tree. The stand-in sends `img-src` as production does and a new test proves the
  check. Looked at and found independent: sentence punctuation (model output) and
  `[Sent a file: X]` (model input); mail threading (ids) and body-less mail (text); ADR numbers
  (0023 is taken, notifications bring 0024).
- **Test reliability, each fixed at its cause:**
  - e2e sign-in right after sign-up answered 401 now and then (`75a3bc8`): sign-up answers 202
    and writes the account in the background on purpose (ARCHITECTURE 5), and the e2e helper
    returned before that write. The helper waits for the user row (15 s at most). The API is
    unchanged.
  - "limits file reads per visitor" served the 121st read now and then (`8f25f61`): a test
    artefact. The counters are fixed 10-minute windows of the wall clock and the 121 reads take
    about 20 s on a loaded machine, so a run that crosses a boundary starts a new count
    (reproduced by moving the boundary into the loop). The limiter is atomic: a new test fires 12
    reads at once against a limit of 3 and exactly 3 are served. `holdQuotaWindow()` keeps these
    tests in one window.
  - e2e "Sent" after a reply timed out at 45 s (`ffb102f`): a real fault in the ticket page, not
    load. When the live `message.updated` (sent) arrived before the response that first brought
    the message, or before the page's single-message fetch, the newer state was dropped or
    overwritten and the reply showed "Queued" until a reload. The page keeps the delivery states
    it heard (`DeliveryLog`) and applies them to responses whose request started earlier. With
    the fix the reply step takes 0.9 to 1.4 s at load average 12 to 16 (5 runs). The job runner
    (woken by the enqueue), its lanes and the event stream (replay with Last-Event-ID) showed no
    stall.
- **Verified:** lint with the header check and typecheck clean; shared unit 36, API unit 955,
  web Karma 381, widget 101; integration `widget`, `mail-threading`, `widget-file-access` and
  `attachments` 100 passed; the three e2e tests above 15 of 15 (5 runs each). The full
  integration and e2e suites run in phase 2.
- **Open for phase 2:** someone with no workspace on `/settings/account` still sees the full
  shell sidebar; the notifications branch rewrites the shell, so the minimal shell comes with it.

## Integration of the 04-12 branches, phase 2 (04-12-2026 to 07-12-2026, `integ/dec04`)

- **Merged:** `feat/notifications` (`a3b08e4`). Conflicts in text: the imports of
  `ai-panel.component.spec.ts` (the hub's new path and `customerMessagesSince`, both kept), the
  ADR index (0023 and 0024) and this file (all three entries kept). `openapi.json` regenerated
  with the repo script: equal to the automatic merge.
- **Read for conflicts in meaning, none found:** the ticket page's `DeliveryLog` hears
  `message.updated` through the hub as before (a resume replays in order, a `reset` refetch
  takes a new mark); the `notify` lane has its own slot and neither fix branch adds a job type
  (the demo harness settles the 12 kinds a demo produces, `notifications.fanout` included,
  `76207c4`); the limiters `notifications-list` and `notifications-mark` share no key with the
  visitor file allowances; the workspace purge walks every collection, so files and feeds both
  go; Preferences (with the new Notifications tab) stays behind a workspace, as the guard and
  the settings menu expect.
- **A file sent without text** is announced by the shared attachment label, never an empty
  snippet: the snippet is the `message.created` preview, which the attachment branch builds
  with `messagePreview`. Integration test for a chat opened with a file and for a later
  file-only message to the assignee (`587b3b3`).
- **No workspace: a minimal shell** (`e767f6a`). Someone who left or deleted their last
  workspace sees Account and "Create a workspace" in the sidebar, the legal pages and the two
  sign-outs in the user menu, and the theme menu. No workspace switcher, no Preferences, no
  bell, no workspace page in the palette or behind the G keys. The stream, the feed and the
  ticket counts are not started; the bell is removed when the feed stops (before, it stayed,
  empty). Spec for both states and the transition; the e2e deletes the only workspace and sees
  no `/events`, `/notifications` or workspace request during six minutes of browser clock.
- **Tests added or repaired:**
  - A reply made from another session while the tab's stream was released shows as Sent after
    the resume, with no reload (`69e8dbb`).
  - The analytics e2e failed once in a full run: the scheduler rolls up at every quarter hour of
    the wall clock and had counted the test's ticket before the page loaded (17:30:00); the
    ticket is now created after the empty page is on screen (`34c7f8a`).
  - The route sweep of `shell.spec.ts` failed once in a full run with seven console lines
    "429 (Too Many Requests)". Cause: since the notification centre every page load opens the
    member's stream, a worker signs all its tests in as one account, and stream opens are
    limited to 30 per user per minute; the sweep alone opens 22. Reproduced (16 loads, then
    the sweep, one account: opens 29 to 33 answered 429 on `/events`). The test-only
    `AUTH_RATE_LIMIT_SCALE` now also multiplies this allowance (`994736c`); without the switch
    the limit stays 30. The same reproduction afterwards: 37 opens, none refused.
  - The widget handover e2e looked for the old notifier's "Open ticket" button; off the ticket
    page the handover is now announced from the feed with the action "Open" (`2755a2d`).
- **Two wording fixes** (text only): the fallback message of "Create a workspace" named a
  maximum of 10 workspaces, the enforced limit is 3 (`MAX_OWNED_WORKSPACES`, API only; the
  API's own message already says 3) (`40d37ef`). The article visibility option read "Internal
  (team and AI only)"; drafts, AI chat and widget suggestions all retrieve with the customer
  audience (published and public only), so it now reads "Internal (team only)" (`7b18154`).
- **Verified** on `7b18154` (07-12, private schemas and ports): lint with the header check,
  format and typecheck clean; unit shared 43, API 979, web 437, widget 101; integration 1328
  passed, 5 skipped; e2e 190 passed, 46 skipped (opt-in or external); widget e2e 24 passed, 4
  skipped; regression gate PASS. All 14 visual baselines match: none regenerated. Production
  build: web initial 399.03 kB (main 392.09 kB, notifications alone 398.32 kB; 0.97 kB under the
  400 kB warning), widget 62,205 bytes, 19,304 gzip (budget 51,200).
- **Manual pass** (04-12, before the last test and wording commits) on the production build
  behind `scripts/pages-local.mjs` (real `_headers`, real proxy function), light theme, 1440
  and 375 px, screenshots in `docs/screenshots/integration-dec04/`: a file-only message from
  the widget reaches the assignee on Analytics as badge and toast ("New reply on #1 from
  Website visitor", the attachment label); Open shows the thumbnail (blob:, 640 px decoded)
  and no "Attached" text; the viewer closes with Esc and focus returns; the reply shows Sent at
  once and the visitor sees it next to their thumbnail; a reload keeps the badge cleared; no
  console, CSP or preload message on `/inbox`, the ticket, `/settings/account` and
  `/auth/login`.
- **Open items:** the widget starts a conversation with a text message, so a file cannot be the
  first message there (the API accepts one). Signing out from `/settings/account` logs two 401s
  in the console: the keyed outlet re-creates the page when the session clears and it asks for
  the device list once more (same code on main). On `/workspaces/new` without a workspace the
  "Account and security" button sits about 4 px into the notice text. The web initial bundle
  has under 1 kB left before the 400 kB warning.
