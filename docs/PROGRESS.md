# Progress tracker

Statuses: Not started, In progress, In review, Accepted, Changes requested.
Dates DD-MM-YYYY.

| Phase                              | Status                                                             | Owner                             | Reviewer verdict                                                                         | Open issues                                                                               |
| ---------------------------------- | ------------------------------------------------------------------ | --------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 0 Foundation                       | Changes requested -> fixes landed, awaiting re-review (28-11-2026) | Architecture + DevOps             | CHANGES REQUIRED (0 critical / 5 high / 18 medium / 14 low), see docs/reviews/phase-0.md | Green CI run incl. compose-smoke needs a remote (M17); deferred review items listed below |
| 1 Design system + app shell        | Not started                                                        | UI/UX + Frontend                  | -                                                                                        | -                                                                                         |
| 2 Auth, tenancy, RBAC              | Not started                                                        | Backend (identity) + Frontend     | -                                                                                        | -                                                                                         |
| 3 Tickets, inbound email, realtime | Not started                                                        | Backend (core) + Frontend         | -                                                                                        | -                                                                                         |
| 4 Knowledge base + RAG             | Not started                                                        | Backend (AI/data)                 | -                                                                                        | -                                                                                         |
| 5 AI layer, triage, drafts, tools  | Not started                                                        | Backend (AI) + Frontend           | -                                                                                        | -                                                                                         |
| 6 Outbound webhooks + analytics    | Not started                                                        | Backend (integrations) + Frontend | -                                                                                        | -                                                                                         |
| 7 Chat widget                      | Not started                                                        | Frontend (widget) + Backend       | -                                                                                        | -                                                                                         |
| 8 Evals in CI                      | Not started                                                        | AI quality                        | -                                                                                        | -                                                                                         |
| 9 Hardening, perf, a11y, DevOps    | Not started                                                        | Security + Perf + DevOps          | -                                                                                        | -                                                                                         |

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
| M15 | Apply ascii_bin ids, `utf8mb4_0900_as_ci` emails, `BINARY(32)` hashes in migrations                          | Backend (identity)          | 2                         |
| L6  | CI check comparing kysely-codegen output with `Database`                                                     | Backend (identity)          | 2                         |
| L8  | Digest-pinned base images, no npm in runtime image, copy workspace node_modules, web `--ignore-scripts`      | DevOps                      | 9                         |
| L9  | Dependabot/Renovate for action SHAs and images                                                               | DevOps                      | 9                         |
| L10 | TLS + HTTP/2 dev profile; multi-tab SSE test                                                                 | DevOps / Backend (core)     | 3, 9                      |
| L11 | Public `/health` without version/uptime (coordinate the shared schema with the Phase 1 UI)                   | Backend + UI                | 9                         |
| L14 | SafeHttpClient with pinned-IP lookup and full special-purpose range coverage                                 | Backend (core/integrations) | 3, 5, 6                   |
| -   | Web: `z.config({ jitless: true })` in `main.ts` to silence zod's Trusted Types probe                         | UI/UX + Frontend            | 1                         |
| -   | Web: fix the 16 lint errors in Phase 1 WIP specs before committing                                           | UI/UX + Frontend            | 1                         |
