# Progress tracker

Statuses: Not started, In progress, In review, Accepted, Changes requested.
Dates DD-MM-YYYY.

| Phase                              | Status                 | Owner                             | Reviewer verdict | Open issues                                                                                                                                    |
| ---------------------------------- | ---------------------- | --------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 Foundation                       | In review (28-11-2026) | Architecture + DevOps             | Pending          | Docker images, compose stack and GitHub Actions workflow written but not executed (no Docker locally, no remote); first CI run validates them. |
| 1 Design system + app shell        | Not started            | UI/UX + Frontend                  | -                | -                                                                                                                                              |
| 2 Auth, tenancy, RBAC              | Not started            | Backend (identity) + Frontend     | -                | -                                                                                                                                              |
| 3 Tickets, inbound email, realtime | Not started            | Backend (core) + Frontend         | -                | -                                                                                                                                              |
| 4 Knowledge base + RAG             | Not started            | Backend (AI/data)                 | -                | -                                                                                                                                              |
| 5 AI layer, triage, drafts, tools  | Not started            | Backend (AI) + Frontend           | -                | -                                                                                                                                              |
| 6 Outbound webhooks + analytics    | Not started            | Backend (integrations) + Frontend | -                | -                                                                                                                                              |
| 7 Chat widget                      | Not started            | Frontend (widget) + Backend       | -                | -                                                                                                                                              |
| 8 Evals in CI                      | Not started            | AI quality                        | -                | -                                                                                                                                              |
| 9 Hardening, perf, a11y, DevOps    | Not started            | Security + Perf + DevOps          | -                | -                                                                                                                                              |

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
