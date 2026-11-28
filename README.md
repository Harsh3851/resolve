# Resolve

Multi-tenant AI support desk: inbound email + chat widget, live ticket board, AI triage,
grounded reply drafts with citations, human-approved agent actions, signed outbound webhooks,
analytics and evals.

- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Decisions: [docs/adr/](docs/adr/README.md)
- Delivery plan and review gates: [docs/PLAN.md](docs/PLAN.md)
- Status: [docs/PROGRESS.md](docs/PROGRESS.md)

## Layout

| Path                    | What                                                                   |
| ----------------------- | ---------------------------------------------------------------------- |
| `packages/shared`       | zod schemas + types shared by every app (`@resolve/shared`)            |
| `apps/api`              | Node 22 + Express 5 + TypeScript API (`@resolve/api`)                  |
| `apps/web`              | Angular 19 dashboard, standalone + Signals + Material (`@resolve/web`) |
| `e2e`                   | Playwright tests (`@resolve/e2e`)                                      |
| `scripts/dev-mongo.mjs` | user-space single-node Mongo replica set for local dev                 |

## Local setup

Requirements: Node 22 (`.nvmrc`), a local MySQL 8 with user `resolve` and databases
`resolve` + `resolve_test`, Google Chrome (Angular unit tests). No Docker needed.

```bash
npm install
cp .env.example .env        # fill MYSQL_PASSWORD; never commit .env
npm run db:migrate          # applies MySQL migrations to MYSQL_DATABASE
npm run dev                 # mongo (27018) + shared watch + api (3000) + web (4200)
```

`npm run dev:mongo` alone starts the dev mongod (binary downloaded once by
mongodb-memory-server into `~/.cache/mongodb-binaries`; data in `.data/mongo`).

## Scripts

| Script                                       | Does                                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint` / `format:check`              | ESLint (type-aware) / Prettier                                                                                             |
| `npm run typecheck`                          | `tsc --noEmit` for every workspace                                                                                         |
| `npm test`                                   | shared + api (unit and integration: real MySQL `resolve_test`, in-memory Mongo replica set) + web (Karma, headless Chrome) |
| `npm run build`                              | shared, api (`apps/api/dist`), web (`apps/web/dist/web/browser`)                                                           |
| `npm run e2e`                                | Playwright smoke; starts mongo, api and web unless already running                                                         |
| `npm run db:migrate -- latest\|down\|status` | Kysely migrations                                                                                                          |

## Containers and CI

`apps/api/Dockerfile`, `apps/web/Dockerfile` (nginx, unprivileged), `docker-compose.yml`
(mysql, mongo replica set, api, web) and `.github/workflows/ci.yml` (format, lint, typecheck,
tests with MySQL service, build, Playwright, image builds).
