# Resolve

A multi-tenant AI support desk. Customer email and chat land in one live inbox, AI triages each
ticket and drafts a reply that cites the company's knowledge base sentence by sentence, and a
person approves every reply and every AI-proposed action before anything happens.

Live demo: _coming soon (not deployed yet)_ · [Architecture](docs/ARCHITECTURE.md) ·
[Decisions (18 ADRs)](docs/adr/README.md) · [Interview guide](docs/INTERVIEW-GUIDE.md) ·
[Learning notes](docs/LEARNING.md)

![Resolve landing page](e2e/tests/visual.spec.ts-snapshots/landing-desktop-light-chromium-linux.png)

## Why it exists

Small support teams want AI help without AI mistakes reaching customers. Resolve treats every
model output as a suggestion that has to show its sources: unsupported sentences are held back,
prompt-injection attempts are contained, and nothing AI-written is sent without a person's
explicit approval. It is also an exercise in building a production-shaped SaaS on free tiers:
one 512 MB API instance, no Redis, no vector database, no ML model in the API process.

## Features

- **Live inbox:** email (IMAP) and chat in one queue, updated over Server-Sent Events with replay
  after reconnects; list and board views, saved views, bulk actions with undo, SLA timers,
  keyboard shortcuts and a command palette.
- **AI triage:** category, priority, sentiment and language, with per-workspace consent, provider
  allowlist, daily quotas and PII redaction before every model call.
- **Cited drafts with a review gate:** each sentence cites a knowledge-base passage; uncited,
  unsupported or contradicted sentences, credential requests and unexpected links are held back,
  and approval re-checks the final text.
- **Agent actions with approval:** tool proposals (for example a refund) need the customer's own
  words as evidence and a person's approval.
- **Knowledge base and RAG:** Markdown, HTML and PDF ingestion in sandboxes, heading-aware
  chunking, hybrid search (vectors plus full text, reciprocal rank fusion), a search debugger.
- **Chat widget:** one script tag, Shadow DOM, allowed origins, signed visitor identity, abuse
  limits for anonymous traffic.
- **Outbound webhooks:** HMAC-signed, SSRF-guarded, retried with backoff, with a delivery log and
  redelivery.
- **Analytics and CSAT:** daily rollups by the workspace's local day, CSV export, single-use
  satisfaction links.
- **Teams:** workspaces, roles (owner, admin, agent, viewer), invites, API keys, audit log.

| Members and roles                                                        | Sign in                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| ![Members page](docs/screenshots/phase-2/members-desktop-1440-light.png) | ![Sign-in page](docs/screenshots/phase-2/login-desktop-1440-dark.png)          |
| ![Mobile shell](docs/screenshots/phase-2/shell-mobile-375-light.png)     | ![Design system](docs/screenshots/phase-2/design-system-desktop-1440-dark.png) |

More in [docs/screenshots](docs/screenshots/) (desktop and 375 px, light and dark).

## Tech stack

| Layer      | Choice                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Web        | Angular 19 (standalone components, Signals), Angular Material, Cloudflare Pages + a Pages Function proxy                                |
| API        | Node 22, Express 5, TypeScript, zod contracts shared with the web app (`packages/shared`)                                               |
| Data       | MySQL 8 / TiDB via Kysely; MongoDB (replica set) via Mongoose for messages, events, jobs and KB chunks                                  |
| Background | MongoDB job queue with leases, fencing and fair claiming; transactional outbox                                                          |
| AI         | Groq (gpt-oss) first, optional Gemini and Workers AI; bge-small-en-v1.5 embeddings (Workers AI in production, local ONNX in dev and CI) |
| Widget     | Framework-free TypeScript bundle, Shadow DOM                                                                                            |
| Testing    | Vitest, Karma, Playwright (with axe accessibility checks and visual baselines), eval harness in replay mode                             |

## Architecture

```mermaid
flowchart LR
  SPA["Angular SPA"] -- "same origin /api" --> Fn["Cloudflare Pages Function proxy"]
  Widget["Chat widget"] -- "public key + allowed origin" --> API
  Fn --> API["Express API<br/>tenant scope per request"]
  API --> MySQL[("TiDB / MySQL")]
  API --> Mongo[("MongoDB")]
  Mongo -- "outbox events" --> Runner["Job runner"]
  Mongo -- "change stream" --> SSE["SSE hub"] --> SPA
  Runner --> LLM["LLM provider chain"]
  Runner --> Emb["Workers AI embeddings"]
  Runner --> Hooks["Webhook endpoints"]
  Runner <--> Mail["Gmail IMAP / SMTP"]
```

Key ideas, each with an ADR: tenant isolation enforced in the query layer (ADR-0007), refresh
token rotation with reuse detection and CSRF protection (ADR-0006), a Mongo job queue and outbox
instead of Redis (ADR-0009), SSE with Last-Event-ID replay (ADR-0008), exact vector search in a
worker thread (ADR-0011), an AI provider chain with consent and redaction (ADR-0010), and the
free-tier deployment topology (ADR-0016). Full detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quality bar

- **Every phase passed an independent review gate** by a reviewer who did not build it, often
  with live attack probes; findings and fixes are in [docs/reviews](docs/reviews/).
- **Tests** (latest recorded runs, 01-12-2026, see [docs/PROGRESS.md](docs/PROGRESS.md)):
  951 API integration tests passed on real MySQL and MongoDB (3 nightly-only timing tests
  skipped); the same suite passed on TiDB v8.5.1 (964 tests); 110 Playwright end-to-end tests
  passed (2 flaky, 4 timed out on a heavily loaded machine); 192 web unit tests.
- **Every tenant-owned endpoint has a cross-tenant negative test**, and role checks have their
  own matrix.
- **CI gates** (`.github/workflows/ci.yml`): format, lint, typecheck, a dependency audit gate,
  unit, integration, end-to-end (including the widget on a separate origin) and the eval gate.
- **Evals in CI:** retrieval (held-out MRR 0.961, recall@8 1.0) and AI quality (triage, citation
  validity, refusals, injection resistance) run in replay mode with the network blocked, against
  per-metric thresholds in `apps/api/evals/thresholds.json`. Live evals and performance budgets
  run nightly.

The eval datasets are small (80 triage tickets, 97 retrieval queries), and the docs say so next to
every number.

## Local setup

Requirements: Node 22 (`.nvmrc`), a local MySQL 8 with user `resolve` and databases `resolve` and
`resolve_test`, Google Chrome (Angular unit tests). No Docker needed.

```bash
npm install
cp .env.example .env        # fill MYSQL_PASSWORD; add GROQ_API_KEY for AI; never commit .env
npm run db:migrate          # applies MySQL migrations to MYSQL_DATABASE
npm run dev                 # mongo (27018) + shared watch + api (3000) + web (4200)
```

`npm run dev:mongo` alone starts the dev mongod (binary downloaded once by mongodb-memory-server
into `~/.cache/mongodb-binaries`; data in `.data/mongo`). In development, outgoing mail is written
to `.data/mail-outbox.jsonl`.

| Path              | What                                                            |
| ----------------- | --------------------------------------------------------------- |
| `packages/shared` | zod schemas and types shared by every app (`@resolve/shared`)   |
| `apps/api`        | API, job runner, evals (`@resolve/api`)                         |
| `apps/web`        | Angular dashboard and the Pages Function proxy (`@resolve/web`) |
| `apps/widget`     | Embeddable chat widget (`@resolve/widget`)                      |
| `e2e`             | Playwright tests (`@resolve/e2e`)                               |

| Script                                       | Does                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `npm run lint` / `format:check`              | ESLint (type-aware) / Prettier                                                                          |
| `npm run typecheck`                          | `tsc --noEmit` for every workspace                                                                      |
| `npm test`                                   | shared, api (unit and integration: real MySQL `resolve_test`, in-memory Mongo replica set), web, widget |
| `npm run build`                              | shared, api, web, widget                                                                                |
| `npm run e2e` / `e2e:widget`                 | Playwright; starts mongo, api and web unless already running                                            |
| `npm run eval:ci -w @resolve/api`            | the CI eval gate (retrieval and AI in replay mode)                                                      |
| `npm run db:migrate -- latest\|down\|status` | Kysely migrations                                                                                       |

## Deployment

Not deployed yet. The target is Cloudflare Pages (web and proxy), Render free (API), MongoDB
Atlas M0 and TiDB Cloud Starter. The runbook is [docs/DEPLOY.md](docs/DEPLOY.md), account setup
is [docs/DEPLOY-SETUP.md](docs/DEPLOY-SETUP.md), and `scripts/rehearse-prod.mjs` runs the built
API in production mode behind the real proxy locally. Docker images and `docker-compose.yml` are
available for self-hosting.

## How it was built

In ten planned phases ([docs/PLAN.md](docs/PLAN.md)), with AI coding agents doing most of the
implementation and an independent review gate closing each phase. Progress, measurements and
every review round are recorded append-only in [docs/PROGRESS.md](docs/PROGRESS.md).
