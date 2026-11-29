# Progress tracker

Statuses: Not started, In progress, In review, Accepted, Changes requested.
Dates DD-MM-YYYY.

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

| Phase                              | Status                                                                                                                           | Owner                             | Reviewer verdict                                                                                                           | Open issues                                                                                                                                                                                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0 Foundation                       | Re-review fixes (N1-N9) landed, awaiting re-review (29-11-2026)                                                                  | Architecture + DevOps             | Re-review: CHANGES REQUIRED (narrowed: N1 high; N2, N3, N4, N6 medium), see docs/reviews/phase-0.md                        | Green CI run incl. compose-smoke needs a remote (M17); deferred review items listed below                                                                                                                                                                                |
| 1 Design system + app shell        | Review fixes landed, awaiting re-review (29-11-2026)                                                                             | UI/UX + Frontend                  | APPROVED WITH CONDITIONS (0 critical / 2 high / 10 medium / 15 low); all highs and mediums fixed except M8 (Phase 0 owner) | See docs/reviews/phase-1.md Resolution: M8 (Architecture + DevOps), L10/L11 (Phase 9), L13 glyph size (Phase 3); CSP `unsafe-hashes` removal (Architecture + DevOps); visual baselines Linux/Chromium only; Phase 3 replaces UI ticket-state unions with shared schemas. |
| 2 Auth, tenancy, RBAC              | Backend: review fixes landed, awaiting re-review (29-11-2026); web auth and workspace UX delivered (29-11-2026), awaiting review | Backend (identity) + Frontend     | Backend review: CHANGES REQUIRED (0/1/9/12), resolution in docs/reviews/phase-2.md                                         | M9 TiDB run (DevOps), L10, L9 purge job, M3 lockout notice, codegen check                                                                                                                                                                                                |
| 3 Tickets, inbound email, realtime | Not started                                                                                                                      | Backend (core) + Frontend         | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 4 Knowledge base + RAG             | Not started                                                                                                                      | Backend (AI/data)                 | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 5 AI layer, triage, drafts, tools  | Not started                                                                                                                      | Backend (AI) + Frontend           | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 6 Outbound webhooks + analytics    | Not started                                                                                                                      | Backend (integrations) + Frontend | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 7 Chat widget                      | Not started                                                                                                                      | Frontend (widget) + Backend       | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 8 Evals in CI                      | Not started                                                                                                                      | AI quality                        | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |
| 9 Hardening, perf, a11y, DevOps    | Not started                                                                                                                      | Security + Perf + DevOps          | -                                                                                                                          | -                                                                                                                                                                                                                                                                        |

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

| Item                                                                                                                                                                                                                                   | Owner                         | Target         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------- |
| M9: run the identity migrations and the integration suite against TiDB Cloud Starter; record version, `tidb_txn_mode`, `tidb_constraint_check_in_place_pessimistic` (duplicate-key timing matters for the sign-up race and slug retry) | DevOps                        | Before deploy  |
| M6 production step: app DB user with only INSERT/SELECT on `audit_logs`, retention under a separate user (ARCHITECTURE 3.1)                                                                                                            | DevOps                        | Before deploy  |
| Mail is sent in-process without retries (invite failures return 503 and revoke the invite; sign-up/forgot failures are logged). Move to durable `mail.send` jobs                                                                       | Backend (core)                | 3              |
| L9: purge revoked/expired `refresh_tokens` and used `email_tokens` older than 7 d                                                                                                                                                      | Backend (core)                | 3 (job runner) |
| L10: reduced member projection (no email) for API-key principals; needs a shared-schema change agreed with the web team                                                                                                                | Backend (identity) + Frontend | 2 (web)        |
| M3 follow-up: notify the account owner when the account bucket saturates                                                                                                                                                               | Backend (identity)            | 5              |
| express-rate-limit stores are per process (Phase 9 shared store); the durable quotas (mail, invites, known networks) are already shared                                                                                                | Security + DevOps             | 9              |
| `kysely-codegen` drift check vs `Database` (L6/L12b)                                                                                                                                                                                   | Backend (identity)            | 2 (CI)         |
| Web auth screens + E2E full flows                                                                                                                                                                                                      | Frontend (done 29-11-2026)    | 2 (web)        |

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
