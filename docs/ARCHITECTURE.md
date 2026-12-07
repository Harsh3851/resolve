# Resolve architecture

Status: Phase 0 baseline (28-11-2026), amended after the Phase 0 review and re-review
(28-11-2026, see `docs/reviews/phase-0.md`). Deployment topology: ADR-0016. This document is the contract every later phase
follows. Changing a decision here requires a new or superseding ADR in `docs/adr/`.

## 1. System overview

Resolve is a multi-tenant AI support desk. A tenant is a **workspace**. Customers write in
through a support email address (IMAP-polled inbox or a provider webhook) or an embeddable
chat widget.
Tickets stream live into the Angular dashboard. AI triages each ticket, drafts replies
grounded in the workspace knowledge base (RAG, with citations) and proposes tool actions.
**Nothing leaves the system without human approval**, except grounded widget AI answers
(ADR-0019): in the chat widget the AI may answer first, only when every sentence is cited and
judged supported by a public KB article, and hands the chat to a person otherwise or on request.

```mermaid
flowchart LR
  subgraph Clients
    W[Angular dashboard<br/>apps/web]
    CW[Chat widget<br/>apps/widget]
  end
  subgraph Edge["Edge (one origin)"]
    NG[Cloudflare Pages: SPA + _headers<br/>Pages Function proxy /api, /health<br/>self-host: nginx]
  end
  subgraph API["apps/api (Node 22, Express 5)"]
    HTTP[HTTP routers /api/v1]
    SSE[SSE hub]
    JOBS[Job workers]
    AI[AI layer<br/>provider chain]
    EMB[EmbeddingProvider<br/>prod: Workers AI; dev/test: transformers.js]
  end
  MY[(MySQL 8 / TiDB Cloud<br/>tenancy, auth, config, quotas)]
  MO[(MongoDB replica set / Atlas<br/>tickets, messages, KB, events, jobs)]
  EP[Email: Gmail IMAP + Gmail API<br/>or provider webhooks]
  LLM[Groq; opt-in Gemini Flash-Lite, Workers AI]
  EXT[Tenant HTTP endpoints<br/>getOrderStatus]
  HOOK[Slack / CRM webhooks]

  W -->|HTTPS| NG -->|secret + client IP header| HTTP
  W <-->|SSE| NG
  CW -->|HTTPS| NG
  EP -->|signed webhook| HTTP
  JOBS -->|IMAP poll| EP
  HTTP --> MY
  HTTP --> MO
  MO -->|change stream| SSE
  JOBS --> MO
  JOBS --> AI --> LLM
  JOBS --> EMB
  JOBS -->|approved actions| EXT
  JOBS -->|HMAC-signed| HOOK
  JOBS -->|approved replies| EP
```

### Runtime units

| Unit               | Responsibility                                                                                                                                                    | Scaling                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `apps/web`         | Agent/admin dashboard SPA. Production: Cloudflare Pages; a Pages Function proxies `/api/*` and `/health` to the API (one origin). Self-host: nginx does the same. | Static, CDN-able           |
| `apps/api` HTTP    | REST `/api/v1`, SSE streams, inbound webhooks, probes `/health` `/ready`.                                                                                         | Stateless; N instances     |
| `apps/api` workers | Same image, `ROLE=worker`: jobs (triage, drafts, embeddings, deliveries, mail).                                                                                   | Independent of HTTP        |
| `apps/widget`      | Embeddable script (Shadow DOM, no framework) for end customers (Phase 7, section 7.8).                                                                            | Static                     |
| MySQL 8            | System of record for identity, tenancy, configuration, quotas. Production: TiDB Cloud Starter (MySQL-compatible, TLS mandatory).                                  | Primary + replicas later   |
| MongoDB            | Ticket/message/KB/AI documents, event log, job queue. Always a replica set.                                                                                       | Atlas M0 or self-hosted RS |

Production (ADR-0016) is one Render free web service (512 MB) running the API image with
`ROLE=all` and `--max-old-space-size=400`, kept warm by a 10-minute ping.
Until Phase 9 a single process runs both HTTP and workers (`ROLE=all`, default). Every
component is written so it can be split without code changes (no in-process state that
is required for correctness; SSE fan-out uses Mongo change streams, jobs use leases).

## 2. Module boundaries

```
packages/shared      zod schemas + types shared by api/web/widget/e2e. No runtime deps but zod.
apps/api/src
  config/            env parsing (fail fast), version
  observability/     pino logger, redaction, (Phase 9) metrics
  http/              app factory, middleware (request context, security, rate limit,
                     validation, errors), routers per module
  lifecycle/         graceful shutdown
  infra/mysql/       Kysely instance, migrator, migrations registry
  infra/mongo/       connection, tenancy plugin, (Phase 3) model registry
  infra/tenancy/     AsyncLocalStorage tenant/system scope shared by Mongo and MySQL guards
  modules/<name>/    one folder per bounded context (Phase 2+):
                       auth, workspaces, members, tickets, messages, inbound, realtime,
                       kb, ai, agent-tools, drafts, webhooks, analytics, widget, jobs
                     each = router.ts (HTTP) + service.ts (use cases) + repository.ts
                     (tenant-scoped data access) + schemas in packages/shared
apps/web/src/app
  core/              http interceptors, auth state, api clients, SSE client
  shell/             layout, navigation (Phase 1)
  features/<name>/   lazy-loaded routes per feature
```

Rules (enforced by review and ESLint; rule 6 is enforced from Phase 0):

1. A module touches its own repositories only; cross-module calls go through the other
   module's service.
2. Routers never import Mongoose models or Kysely directly; services never read `req`.
3. Request/response bodies are zod schemas in `packages/shared` (`<module>.schemas.ts`);
   the API validates inputs with them and the web app parses responses with them.
4. Only `infra/` knows connection details; only repositories know table/collection names.
5. Import zod as `import * as z from 'zod'` (never `import { z }`): the namespace form lets
   the Angular bundler tree-shake zod locales (measured: lazy chunk 465 kB -> 107 kB raw).
6. Raw driver access is confined to `apps/api/src/infra/**`: ESLint bans `mongodb` imports
   and `.collection` / `.db` property access everywhere else in `apps/api/src`.

## 3. Data model

IDs: ULIDs (`CHAR(26) CHARACTER SET ascii COLLATE ascii_bin`, time-sortable, non-enumerable) for every MySQL primary key and every
cross-store reference (`workspaceId`, `userId`). Mongo documents use `ObjectId` `_id` and
carry `workspaceId` as the ULID string. See ADR-0005. All timestamps are UTC
(`datetime(3)` in MySQL, `Date` in Mongo); the API serialises ISO-8601 and the UI renders
DD-MM-YYYY.

### 3.1 MySQL (Kysely, InnoDB)

Column conventions (Phase 2 migrations must follow them):

- IDs and id references: `CHAR(26) CHARACTER SET ascii COLLATE ascii_bin`.
- Emails: stored NORMALISED (trim, Unicode NFC, then lower-case) in
  `VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` with a unique index. Case-insensitive
  through normalisation, accent-SENSITIVE through binary comparison (`jose@x.com` and
  `josé@x.com` are different accounts), and portable across MySQL 8 and TiDB (which lacks
  `utf8mb4_0900_as_ci`). Every lookup normalises the input the same way.
- Token hashes (SHA-256): `BINARY(32)`.
- Other text: `utf8mb4` with `utf8mb4_0900_ai_ci`.
- Every table is classified in the `TenantGuardPlugin` registry (section 4.3) in the same
  change that creates it.

| Table               | Key columns                                                                                                                                                                                                                                                                  | Indexes / constraints                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `workspaces`        | id, name, slug, plan, ai_daily_quota, created_at, deleted_at                                                                                                                                                                                                                 | uq slug                                                                                     |
| `users`             | id, email (normalised, `utf8mb4_bin`), password_hash (argon2id), display_name, email_verified_at, disabled_at, password_changed_at, last_workspace_id (FK set null), created_at, updated_at                                                                                  | uq email                                                                                    |
| `memberships`       | workspace_id, user_id, role enum(owner,admin,agent,viewer), created_at                                                                                                                                                                                                       | pk (workspace_id,user_id); idx user_id                                                      |
| `invites`           | id, workspace_id, email, role, token_hash, invited_by, expires_at, accepted_at, accepted_by, revoked_at, created_at                                                                                                                                                          | uq token_hash; idx (workspace_id,email); idx (workspace_id,created_at)                      |
| `refresh_tokens`    | id, user_id, family_id, family_created_at, token_hash, parent_id, expires_at, revoked_at, revoke_reason, user_agent, ip                                                                                                                                                      | uq token_hash; idx family_id; idx (user_id,revoked_at)                                      |
| `email_tokens`      | id, user_id, purpose enum(verify_email,reset_password), token_hash, expires_at, used_at                                                                                                                                                                                      | uq token_hash; idx (user_id,purpose)                                                        |
| `api_keys`          | id, workspace_id, kind enum(widget_public,server), name, prefix, key_hash, scopes json, allowed_origins json, created_by, created_at, last_used_at, revoked_at                                                                                                               | uq key_hash; idx (workspace_id,created_at)                                                  |
| `audit_logs`        | id, workspace_id (null for account events), actor_type enum(user,api_key,system,anonymous), actor_id, action, target_type, target_id, meta json, ip, user_agent, request_id, created_at                                                                                      | idx (workspace_id,id); idx (workspace_id,action,id); idx (actor_id,id); no FKs, append-only |
| `channels`          | id, workspace_id, type enum(email,widget), name, address_key (public plus-address key), route_key_hash (webhook URL secret, SHA-256), webhook_provider enum(postmark,sendgrid,mailgun) null, provider_address, basic_auth_user, basic_auth_hash, signing_secret_enc, enabled | uq address_key; uq route_key_hash; idx (workspace_id,type) (Phase 3, see 7.5)               |
| `sla_policies`      | id, workspace_id, priority enum(low,normal,high,urgent), first_response_mins, resolution_mins                                                                                                                                                                                | uq (workspace_id,priority)                                                                  |
| `webhook_endpoints` | id, workspace_id, url, secret_enc, events json, enabled, consecutive_failures, disabled_reason                                                                                                                                                                               | idx workspace_id                                                                            |
| `tool_configs`      | id, workspace_id, tool enum(get_order_status), endpoint_url, auth_header_enc, timeout_ms, enabled                                                                                                                                                                            | uq (workspace_id,tool)                                                                      |
| `ai_settings`       | workspace_id (pk), ai_enabled (default false), consent_by, consent_at, consent_version, allowed_providers json (default `["groq"]`), gemini_opt_in, workers_ai_opt_in, auto_triage, drafts_enabled, tools_enabled, tone, language                                            | pk workspace_id                                                                             |
| `usage_counters`    | workspace_id, day date, metric varchar(32), count bigint                                                                                                                                                                                                                     | pk (workspace_id,day,metric)                                                                |

`*_enc` columns hold AES-256-GCM ciphertext in the format `v1:<kid>:<iv>:<tag>:<ct>`
(`v1` is the format version, `kid` the key id; keys from `ENCRYPTION_KEYS`, rotation by
adding a new kid). Token columns store the SHA-256 (`BINARY(32)`) of a 256-bit random token,
never the token. Foreign keys are declared (`ON DELETE CASCADE` from
`workspaces`/`users` to dependants). Every tenant-owned table leads its secondary indexes
with `workspace_id`.

**Audit log in MySQL (Phase 2 change).** `audit_logs` moved from Mongo to MySQL so each entry
commits in the same transaction as the security change it records (refresh-reuse revocation,
role change, password reset), and so account-level events without a workspace (login, reset)
have a home. It is append-only: TiDB has no triggers, so the `AppendOnlyPlugin` (Kysely) rejects
UPDATE/DELETE on it outside the system scope and the repository has no update/delete methods.
Workspace entries are written in that workspace's tenant scope (tenant guard applies);
account events go through `modules/audit/system-repository.ts`. Retention (400 d) is a Phase 9
job and is the only code allowed to UPDATE/DELETE audit rows: the plugin accepts those
statements only under the system-scope reason `audit retention`, and rejects REPLACE, upserts
(`ON DUPLICATE KEY UPDATE`) and `INSERT IGNORE` on `audit_logs` in every scope (review M6).
**Production step (TiDB, DevOps):** run the API as a DB user with only `INSERT, SELECT` on
`audit_logs` (`GRANT INSERT, SELECT ON resolve.audit_logs TO 'resolve_app'`; full DML elsewhere)
and run retention under a separate user, so even raw SQL in the app cannot rewrite the trail.
Implemented (release security RS-M4): `npm run db:grants` prints the per-table grants for
`resolve_app` and `resolve_migrate`; `db:migrate` uses `MIGRATION_MYSQL_USER`; audit retention is
`npm run db:migrate -- retention` (`infra/retention/audit-retention.ts`).
Lists are ordered in SQL with keyset pagination (indexes `(workspace_id, id)` on invites and
api_keys) (`WHERE workspace_id = ? AND id < ? ORDER BY id
DESC LIMIT n+1`): audit log, invites and API keys take `before` + `limit` and return
`nextBefore`. The tenant guard accepts only a parameter-free `asc`/`desc` keyword in an order-by
direction slot and only `first`/`last` in its `nulls` slot (review M7, approved 29-11-2026;
re-review RL1).

### 3.2 MongoDB (Mongoose, replica set)

Every tenant document has `workspaceId` and **every index of a tenant collection starts with
`workspaceId`** (the tenancy plugin rejects any query not scoped to the current workspace,
section 4.3). `jobs` and `counters` are **system collections** (registered as system schemas):
they are exempt from the leading-`workspaceId` rule and are accessed only through audited
infra code under a system scope.

| Collection             | Purpose / notable fields                                                                                                                                                                                                                                                                                                                                                  | Indexes                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tickets`              | number (per-workspace seq), subject, status(open,pending,resolved,closed), priority, category, sentiment, channel, customer{email,name,externalId}, assigneeId, tags[], slaDueAt, firstResponseAt, resolvedAt, aiStatus, csat{score,comment,at}, lastMessageAt                                                                                                            | {ws,number} uq; {ws,status,lastMessageAt:-1}; {ws,assigneeId,status}; {ws,customer.email}; {ws,tags}; {ws,slaDueAt} partial(status open/pending) |
| `messages`             | ticketId, direction(in,out,internal), authorType(customer,agent,ai,system), authorId, text, htmlSanitized, email{messageId,inReplyTo,references[]}, attachments[{name,size,type,storageKey}]                                                                                                                                                                              | {ws,ticketId,createdAt}; {ws,email.messageId} uq partial                                                                                         |
| `kb_collections`       | name (unique per workspace), description (Phase 4)                                                                                                                                                                                                                                                                                                                        | {ws,name} uq                                                                                                                                     |
| `kb_documents`         | kind(article,file), title, body (sanitised markdown), sourceType(markdown,html,text,pdf), status(draft,published), visibility(internal,public), collectionId, tags[], version, contentHash, authorId, file{name,mimeType,size}, index{state(queued,processing,ready,failed), indexedVersion, chunkCount, embeddingModel, error, attempts, progress, requestSeq} (Phase 4) | {ws,_id:-1}; {ws,contentHash}; {ws,collectionId}; {ws,index.state}                                                                               |
| `kb_document_versions` | documentId, version, title, body, contentHash, size, authorId (newest 20 kept)                                                                                                                                                                                                                                                                                            | {ws,documentId,version:-1} uq                                                                                                                    |
| `kb_chunks`            | documentId, docVersion, ord, headingPath, anchor, context, text, tokenCount, hash, embedding (BinData float32 LE x 384), embeddingModel, dims                                                                                                                                                                                                                             | {ws,documentId,docVersion,ord} uq; {ws,embeddingModel}; text {ws:1,context:"text",text:"text"} (weights 2/1)                                     |
| `kb_state`             | generation (bumped in the same transaction as every retrieval-affecting change; vector cache refresh signal)                                                                                                                                                                                                                                                              | {ws} uq                                                                                                                                          |
| `ai_drafts`            | ticketId, body, citations[{chunkId,documentId,quote}], provider, model, groundingScore, status(pending,approved,edited,rejected,sent), editRatio, decidedBy, decidedAt                                                                                                                                                                                                    | {ws,ticketId,createdAt:-1}; {ws,status,createdAt}                                                                                                |
| `agent_actions`        | ticketId, tool, args, status(proposed,approved,rejected,executing,succeeded,failed), result, decidedBy, idempotencyKey                                                                                                                                                                                                                                                    | {ws,ticketId,createdAt}; {ws,idempotencyKey} uq                                                                                                  |
| `events`               | seq (per-workspace), type, payload, actor, createdAt                                                                                                                                                                                                                                                                                                                      | {ws,seq} uq; TTL createdAt 24 h                                                                                                                  |
| `notifications`        | per member (ADR-0024): userId, type, ticketId, ticketNumber, subject/snippet (clipped), actorLabel, slaKind, handoverReason, sourceKey, createdAt, readAt; newest 200 kept per member                                                                                                                                                                                     | {ws,userId,sourceKey} uq; {ws,userId,_id:-1}; {ws,userId,readAt}; {ws,ticketId,userId}; TTL createdAt 30 d                                       |
| `quota_counters`       | _id `<key>@<window>` or `mark:<key>`, count, expiresAt. System collection: durable shared counters (mail caps and budget, invite quotas, known sign-in networks; keys hold hashes, never addresses)                                                                                                                                                                       | TTL expiresAt                                                                                                                                    |
| `system_events`        | origin (instance id), event {type, workspaceId?, userId?, ...}, createdAt. System collection: cluster-wide cache-invalidation signals (Phase 2)                                                                                                                                                                                                                           | TTL createdAt 1 d                                                                                                                                |
| `counters`             | _id `<ws>:<name>`, seq                                                                                                                                                                                                                                                                                                                                                    | _id                                                                                                                                              |
| `jobs`                 | type, priorityClass(interactive,bulk), workspaceId, payload, runAt, status(queued,running,done,failed,dead), attempts, maxAttempts, lockedBy, leaseToken, lockedUntil, lastError, idempotencyKey, requestId                                                                                                                                                               | {status,priorityClass,runAt}; {status,lockedUntil}; {idempotencyKey} uq partial; TTL done 7 d                                                    |
| `webhook_deliveries`   | endpointId, eventId, eventType, attempt, status(pending,succeeded,failed,dead), responseStatus, durationMs, nextAttemptAt                                                                                                                                                                                                                                                 | {ws,endpointId,createdAt:-1}; {ws,eventId,endpointId} uq                                                                                         |
| `inbound_receipts`     | provider, providerMessageId, receivedAt                                                                                                                                                                                                                                                                                                                                   | {ws,providerMessageId} uq (any provider, 7.5); TTL 30 d                                                                                          |
| `ai_cache`             | key (sha256), response, provider, model                                                                                                                                                                                                                                                                                                                                   | {ws,key} uq; TTL 7 d                                                                                                                             |
| `ai_calls`             | purpose, provider, model, latencyMs, tokensIn/Out, outcome, fallbackFrom, requestId                                                                                                                                                                                                                                                                                       | {ws,createdAt:-1}; TTL 90 d                                                                                                                      |
| `widget_configs`       | publicKey (`rs_pk_<ws>_<random>`), keyVersion, enabled, allowedOrigins[], title, greeting, accentColor, position, locale, kbSuggestions, identityMode(off,optional,required), identitySecretEnc (AES-GCM) (Phase 7, 7.8)                                                                                                                                                  | {ws} uq                                                                                                                                          |
| `widget_visitors`      | _id (visitor ULID), keyVersion, tokenVersion, ticketId (the one conversation), email (verified only), name, origin, lastSeenAt, expiresAt (Phase 7, 7.8)                                                                                                                                                                                                                  | {ws,createdAt:-1}; TTL expiresAt                                                                                                                 |

Cross-store rules: MySQL is authoritative for "does this workspace/user/membership exist".
Workspace deletion is a soft delete in MySQL; after a 30-day grace period the daily retention
sweep (`infra/retention/sweeper.ts`, release security RS-M3) purges every Mongo document with the
workspace's id (collections discovered at run time), its quarantined mail and storage ledger,
and every MySQL tenant row except the append-only audit log, then the workspace row. Single
tickets follow the same pattern: a deleted ticket stays in the trash for 30 days and is then
purged with everything tied to it (section 7.10). Writes that must be atomic with an event (ticket change + `events` insert,
job enqueue) use a Mongo transaction (outbox pattern), which is why Mongo is always a
replica set (ADR-0004).

## 4. Tenancy

### 4.1 Model

A user may belong to many workspaces with one role each. The active workspace is explicit
in every tenant route: `/api/v1/workspaces/:workspaceId/...`. The access token carries
`sub` (user id) and `sid` (session = refresh-token family) only; membership and role are loaded
per request and cached for 30 s per user+workspace. Revocation propagates through system events
(`membership.changed`, `user.disabled`, `user.changed`, `sessions.revoked`, `workspace.deleted`,
`api_key.revoked`) inserted into the `system_events` system collection and fanned out by one
change stream per instance (Phase 2: a separate collection rather than the tenant `events`
outbox, because these signals have no workspace `seq` and must never be replayed to SSE
clients). Every instance evicts the affected cache entries (and, from Phase 3, closes the
affected SSE streams), so revocation takes effect within about 1 s, and at worst within the 30 s
cache TTL if the change stream is down; a failed publish is logged and the local cache is always
evicted synchronously.

### 4.2 Request pipeline

`authenticate` (verify JWT; reject users with `disabled_at` and sessions whose refresh family is
no longer live, both cached 30 s; or resolve a scoped workspace API key `rs_sk_...` on routes
that allow keys) -> `resolveTenant`
(load membership for `:workspaceId`; a missing membership or a soft-deleted workspace returns
**404**, not 403, to avoid confirming existence; enters the tenant scope, section 4.3) ->
`authorize(permission)` (role for members, scope for API keys) -> handler receives a
`TenantContext { workspaceId, principal, role, meta }`. The guards are derived from the route
contract (`packages/shared/src/api/contracts.ts`: auth mode, `:workspaceId`, permission) by
`http/contract-route.ts`, and inputs are validated only after authorisation, so a route cannot
be mounted with weaker guards than it documents. Per-principal (600/min) and per-workspace
(3000/min) limiters run inside the pipeline.

### 4.3 Enforcement: scope context, repositories and runtime guards

ADR-0007 holds the rationale. The guards below are implemented in Phase 0; Phase 2 wires
them into the request pipeline.

**Scope context** (`apps/api/src/infra/tenancy/context.ts`): an `AsyncLocalStorage` holding
either `{ kind: 'tenant', workspaceId, userId?, requestId? }` or `{ kind: 'system', reason }`.
`runInTenant(scope, fn)` is entered by `resolveTenant` and by the job runner (from the stored
job record). `runAsSystem(reason, fn, { requestId? })` may only be imported in
`apps/api/src/infra/**` and in files named `system-repository.ts` (ESLint); every call is
audited through a configurable auditor (pino at info: reason, caller file:line, requestId,
outer workspace) registered at boot by `main.ts` and the migrate script. Lookups that must run
before a workspace is known (API key by hash, invite by token hash, workspace by slug; Phase 3
adds channel by route key) use `resolveThenEnterTenant(db, { by, value, reason }, fn)`
(`infra/tenancy/system-lookup.ts`, lint-restricted like `runAsSystem`): the helper runs the
registered single-column lookup itself in system scope, returns only the workspace id, audits
the real caller, and `fn(workspaceId)` runs in that tenant's scope (Phase 0 final check F3).
Reads that span tenants by nature (the signed-in user's workspace list) use `runAsSystem` in a
`system-repository.ts`. Both scope helpers start lazy thenables (a
Mongoose `Query` executes only when awaited) inside the scope, so returning an un-awaited query
from `fn` is safe; work scheduled outside the callback (timers, emitters created earlier) does
not inherit the scope and is rejected by the guards.

**Repositories** are created from a `TenantContext` (`repos.forTenant(ctx)`); every method
adds the scope; no exported method accepts a raw filter or omits it. Inserts take
`workspaceId` from the context, never from the request body (bodies are zod-parsed with
`workspaceId` absent from the schema, so it is stripped). Models and Kysely table access are
importable only from `repository.ts` files and infra (lint rule).

**Mongoose guard** (defence in depth, global plugin):

- Global options `strictQuery: 'throw'` and `strict: 'throw'`: unknown filter keys and unknown
  document fields throw instead of being silently stripped (a typo'd key such as
  `workspaceID` or `stauts` can no longer widen a read, update or delete).
- Every schema with a `workspaceId` path is guarded. A schema without one must be explicitly
  registered as a system schema, otherwise model compilation throws.
- Document writes: the plugin sets `shardKey: { workspaceId: 1 }` on tenant schemas, so
  document `save()`, `doc.updateOne()` and `doc.deleteOne()` include `workspaceId` (as loaded)
  in their filter. A hydrated document carrying a foreign `_id` matches nothing
  (`DocumentNotFoundError`); operations on a tenant's own documents work.
- Rule: top-level strict equality `filter.workspaceId === scope.workspaceId` (a string, never
  an operator object such as `$in`, `$ne` or `$exists`). Applies to every query operation
  (`find*`, `count*`, `distinct`, `update*`, `replaceOne`, `delete*`, `findOneAnd*`),
  `insertMany` and `save` (each document's `workspaceId` must equal the scope), `bulkWrite`
  (each operation's filter and inserted/replacement document) and `aggregate`.
- Aggregate: the first stage must be `$match` carrying the equality, or (Atlas search) a
  `$vectorSearch` whose `filter.workspaceId` strictly equals the scope, or a `$search` whose
  `compound.filter` contains `{ equals: { path: 'workspaceId', value: <scope> } }`. `$lookup`, `$unionWith`
  and `$graphLookup` into any collection need a sub-pipeline whose first `$match` (or
  `restrictSearchWithMatch` for `$graphLookup`) carries the equality; the walk recurses into
  `$facet` and nested pipelines; `$out` and `$merge` are rejected.
- Updates and replacements may not change `workspaceId`.
- `estimatedDocumentCount` and `watch` are banned on tenant models.
- No scope: every operation on a tenant model throws. System scope: checks are bypassed.
- `sanitizeFilter` stays on, so user-supplied `$` operators are neutralised before the guard.

**Kysely guard** (`TenantGuardPlugin`, a `KyselyPlugin` using `transformQuery`, installed in
`createMysql`):

- Every table is classified in a registry: `tenant` with its scope column (`workspace_id`,
  or `id` for `workspaces`) or `global` (`users`, `refresh_tokens`, `email_tokens`, migrator
  tables). Unknown tables throw.
- Tenant scope: every select/update/delete/insert node, including subqueries and joins, must
  carry a top-level AND-ed `<table>.workspace_id = <scope value>` equality for each tenant table
  it references. `OR`, `IN` lists and missing predicates throw. Inserts must carry the scope
  value in every row; updates may not change `workspace_id`; raw SQL (`sql` template) throws.
  CTE names equal to a registered table name are rejected, so a CTE cannot shadow a tenant
  table and disable the check.
- No scope: queries touching tenant tables, and raw SQL, throw. System scope bypasses the
  guard (migrations and readiness run as system).

**Raw driver access** (`mongodb` imports, `Model.collection`, `connection.db`, including
computed access `m['collection']` and destructuring `const { collection } = m`) is
lint-banned outside `apps/api/src/infra/**`.

### 4.4 Threat model (tenancy)

| Threat                                                           | Control                                                                                       | Test that must exist                              |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| IDOR: user of ws A reads ws B ticket by id                       | All lookups are `(workspaceId, id)`; route ws must match membership                           | A's token on B's ticket id -> 404                 |
| Path ws swap: valid ticket of A requested under `/workspaces/B/` | Membership check on B fails -> 404                                                            | yes                                               |
| Body injection of `workspaceId`                                  | Stripped by schema; repo sets it from context                                                 | create with foreign ws in body lands in own ws    |
| Mongo operator injection (`{"$ne":...}`)                         | `sanitizeFilter`, zod types (strings, not objects), guard requires string equality            | operator payload rejected                         |
| Typo'd filter key widens a query                                 | `strictQuery: 'throw'`                                                                        | unknown key throws for find/updateMany/deleteMany |
| Unscoped or foreign-scoped query (developer error)               | Mongoose and Kysely runtime guards against the ALS scope (section 4.3)                        | one negative test per bypass vector               |
| Hydrated foreign `_id` saved / CTE shadowing a tenant table      | `shardKey` filter on document writes; CTE names may not equal registered tables               | foreign save is a no-op/throws; shadow CTE throws |
| `runAsSystem` spreading into request paths                       | Import allow-list (infra, `system-repository.ts`), audited calls, `resolveThenEnterTenant`    | lint test; auditor receives every call            |
| Disabled user / deleted workspace keeps access                   | `authenticate` and `resolveTenant` checks; system events evict caches                         | Phase 2 negative tests                            |
| Cross-tenant leakage via SSE                                     | Subscriptions keyed by membership-verified ws; per-event permission filter                    | B never receives A's events                       |
| Cross-tenant leakage via RAG / cache                             | Vector search and `ai_cache` keyed by workspace first; cache key includes ws                  | A's KB never cited for B                          |
| Webhook / tool SSRF into internal network                        | URL allowlist rules + DNS resolution check (section 7.3)                                      | private IP targets rejected                       |
| Stale role after demotion                                        | Membership loaded per request (30 s cache, evicted on every instance by `membership.changed`) | demoted agent loses approve within ~1 s           |
| Enumeration                                                      | ULIDs, 404 for non-members, uniform auth error messages                                       |                                                   |

## 5. Authentication

ADR-0006 holds the rationale. The browser always talks to ONE origin (ADR-0016): in
production the Cloudflare Pages Function proxies `/api/*` to the API, self-hosted nginx does
the same, so both cookies below are first-party; cross-site cookies are never used.

| Item                                                 | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Password hashing                                     | argon2id (`argon2` package), m=19 MiB, t=2, p=1, at most 2 concurrent operations behind a bounded queue (32 waiters, 5 s deadline; beyond that 503 `SERVICE_UNAVAILABLE` + `Retry-After`, review M5). Exactly one verification per check; the dummy hash for unknown accounts is computed once at start-up (`api.init`, before listening) outside the queue, a failure is never cached, every argon2 call is tracked and `api.stop()` waits for them (an unobserved native hash aborted CI workers with `Napi::Error`), so overload behaves identically for known and unknown emails (re-review RH1). Passwords are NFC-normalised before hashing and verification (no legacy fallback: no production hashes predate it). Overload 503s do not count as failed logins. Min length 10, max 128, common-password deny-list: a short shared list (also in the browser) plus, server-side, every 10+ character entry of the NCSC/HIBP 100k list (about 9 100, `modules/auth/common-passwords-data.ts`) on sign-up, reset, change and invite acceptance (400 `VALIDATION_FAILED` on the field).                                                                                                                                                                                                                                                                                                                     |
| Access token                                         | JWT HS256 (`ACCESS_TOKEN_SECRET`, >= 32 bytes, `kid` header for rotation), TTL 15 min, claims `sub, sid, iat, exp, jti, iss, aud` (`sid` = refresh family, so a revoked session's access tokens stop working within the 30 s status cache). `kid` = first 16 hex chars of SHA-256(secret); `ACCESS_TOKEN_PREVIOUS_SECRET` stays valid during rotation. Sent as `Authorization: Bearer`. Web keeps it in memory only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Refresh token                                        | 256-bit opaque random, stored as SHA-256 (`BINARY(32)`) in `refresh_tokens` with `family_id` and `family_created_at`. Cookie `__Secure-rs_rt`: httpOnly, Secure, SameSite=Strict, Path=`/api/v1/auth`, Max-Age 30 d (sliding; absolute family cap 90 d from `family_created_at`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Rotation                                             | Every `/auth/refresh` revokes the presented token (`replaced`) and issues a child in the same family, in one MySQL transaction (`SELECT ... FOR UPDATE`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Reuse detection                                      | Presenting a revoked token revokes the **whole family** (`reuse_detected`), writes an audit log, returns 401. Exception (grace window): if the presented token was replaced less than 10 s ago and the request has the same user agent and the same IP /24 (IPv4) or /56 (IPv6), the server issues a **new sibling** in the same family (parent stays `replaced`). Raw tokens are never stored, so nothing is ever returned from storage. A grace-window refresh from a different UA or network counts as reuse.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| CSRF (cookie routes `/auth/refresh`, `/auth/logout`) | SameSite=Strict + mandatory `Origin` check against the allowlist + family-bound double-submit token: cookie `__Host-rs_csrf` (readable, Secure, SameSite=Strict, Path=`/`) holds `HMAC-SHA256(CSRF_SECRET, family_id)`; the server requires header `X-CSRF-Token` to equal the cookie AND the HMAC to match the family of the presented refresh cookie. All other routes use bearer tokens, which browsers never attach automatically, so they are not CSRF-able.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Login                                                | Uniform error `INVALID_CREDENTIALS` for unknown email / wrong password; dummy hash verify for unknown emails (timing: median difference < 10 ms over 200 samples). Rate limits: 10 / 15 min per IP+email, 100 / 15 min per IP, and per account 20 failures / hour across all IPs (distributed credential stuffing). argon2 hashing runs behind a concurrency semaphore (2 on the 512 MB production instance) to bound memory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Sign-up                                              | `POST /auth/signup` hashes the password and answers 202 with the same body for every email; the lookup, writes and mail run in the background, so neither body nor timing reveals the branch (review L1, measured < 10 ms median difference). A new email gets user + workspace (Owner) + verification mail; a registered email gets an "account exists" notice. Concurrent duplicates resolve on the unique email. Unverified accounts cannot mint API keys or create further workspaces (cap 3 owned per user, release fixes P1-3). The verification mail tells a reader who did not sign up to use "Forgot password" instead (pre-account hijack, review M1).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Email verification                                   | 256-bit token, SHA-256 stored, 24 h, single use; a new link supersedes older ones. Unverified users can sign in but cannot invite members or connect channels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Password reset                                       | `POST /auth/password/forgot` always 202 (work in the background). Up to 3 reset links may be live per account and a new request never invalidates an older one, so nobody can keep a victim's link dead (review M4); further requests are dropped silently. `POST /auth/password/reset` checks the token before hashing the new password (M5); success consumes all reset links, revokes every refresh family and every API key the user minted (ADR-0017, M1). Changing the password also consumes outstanding reset links (L7).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Mailer                                               | `Mailer` interface; `OutboxMailer` (dev/test: appends JSON lines to `MAIL_OUTBOX_PATH`; logs only tag and path, never bodies) `SmtpMailer` (nodemailer; `requireTLS` on 587; local, compose and self-hosted) and `GmailApiMailer` (the same nodemailer-built message posted to the Gmail API over HTTPS with an OAuth refresh token; production on Render, which blocks SMTP ports, ADR-0020). Config validation **rejects** `MAIL_TRANSPORT=outbox` in production. Links carry tokens in the URL fragment (`/invite#token=`), so tokens never reach server logs. Failures are never silent: invite creation revokes the invite and returns 503 `EMAIL_DELIVERY_FAILED`; resend-verification returns 503; enumeration-safe paths (sign-up, forgot-password) log at error level. Until the Phase 3 job queue, mail is sent in-process (no retries).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Mail abuse controls                                  | Every transport is wrapped by `GuardedMailer` (review H1, re-review RH2/RM1). Per-recipient caps (3 / hour, 10 / day) are kept per mail class: `reset`, `verify`, and `notice` (invites, "account exists"), so third-party-triggered notices can never use up the recipient's own recovery mail; at most one "account exists" notice per address per day. A platform daily budget (`MAIL_DAILY_BUDGET`, default 400, below Gmail's quota) of which notices may use only `budget - MAIL_PRIORITY_RESERVE`. Invites: 20 / hour per sender (5 for accounts younger than 24 h) and 100 / day per workspace (429). Verification mail for accounts younger than 24 h (sign-up and its resends) is not priority mail: it has its own platform-wide slice (30 / hour, 100 / day) inside the non-priority budget, so sign-up floods can never take the reset reserve; sign-up itself is limited per address, per /24 or /56 network and platform-wide (final check FC-M1). Every cap is an atomic reservation in the durable `quota_counters` collection (`findOneAndUpdate` with `count < limit` in the filter and upsert), refunded when a later cap refuses, the invite is not created, or the transport fails; parallel bursts cannot exceed any cap. An undelivered reset link is deleted so it does not hold one of the 3 live-link slots. Invite subjects are constant; names in bodies are capped and defanged. |
| Logout                                               | Revokes the family, clears both cookies. "Sign out everywhere" revokes all families. Sessions are listed (`GET /auth/sessions`, one per family) and revocable one by one; changing the password revokes every other family, a reset revokes all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Lockout                                              | The per-account limiter (20 failures / hour) counts failures for every submitted email, registered or not, so a locked response never reveals existence. It does not apply on networks (IPv4 /24, IPv6 /56) the account signed in from before (60-day durable marker), so failures sprayed from elsewhere cannot lock the owner out of their usual network (review M3); the per IP+email limit (10 / 15 min) still applies everywhere.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

**Display name (T4, 01-12-2026).** `PATCH /auth/me` changes the caller's display name only
(1-80 characters after trimming and NFC, no control or bidi-override characters, at least one
letter or digit in any script; email change is a separate, later flow). It is limited to 20 per
user per hour, audited as `user.profile_updated` (field names only, no personal data), evicts the
identity caches cluster-wide (`user.changed`) and publishes realtime `member.updated
{userId, displayName}` to each workspace of the user, so members lists, assignee pickers and open
dashboards rename them in place.

## 6. Authorization (RBAC)

Roles: **Owner, Admin, Agent, Viewer** (per workspace). End customers (email/widget) are
not users and have no dashboard access; they act only on their own conversation through a
widget session token or an email thread token. The source of truth is
`packages/shared/src/auth/rbac.ts` (`ROLE_PERMISSIONS`, `hasPermission`, `canAssignRole`,
`canChangeRole`), used by API guards and by the web app to hide actions; the API is the only
enforcement point. `hasPermission` returns `false` for unknown role strings.

| Permission                                           | Owner |           Admin            | Agent | Viewer |
| ---------------------------------------------------- | :---: | :------------------------: | :---: | :----: |
| workspace.read                                       |   Y   |             Y              |   Y   |   Y    |
| workspace.update                                     |   Y   |             Y              |   -   |   -    |
| workspace.delete                                     |   Y   |             -              |   -   |   -    |
| billing.manage                                       |   Y   |             -              |   -   |   -    |
| members.read                                         |   Y   |             Y              |   Y   |   Y    |
| members.invite / members.updateRole / members.remove |   Y   | Y (roles below admin only) |   -   |   -    |
| apiKeys.manage, channels.manage, sla.manage          |   Y   |             Y              |   -   |   -    |
| tickets.read                                         |   Y   |             Y              |   Y   |   Y    |
| tickets.update, tickets.assign                       |   Y   |             Y              |   Y   |   -    |
| tickets.delete                                       |   Y   |             Y              |   -   |   -    |
| messages.reply                                       |   Y   |             Y              |   Y   |   -    |
| drafts.read                                          |   Y   |             Y              |   Y   |   Y    |
| drafts.approve, agentActions.approve                 |   Y   |             Y              |   Y   |   -    |
| kb.read                                              |   Y   |             Y              |   Y   |   Y    |
| kb.write                                             |   Y   |             Y              |   -   |   -    |
| ai.configure, tools.configure, webhooks.manage       |   Y   |             Y              |   -   |   -    |
| analytics.read                                       |   Y   |             Y              |   Y   |   Y    |
| audit.read                                           |   Y   |             Y              |   -   |   -    |

Role changes: `canAssignRole(actor, role)` is for invites only (granting a role to a
non-member). `canChangeRole(actor, currentRole, newRole)` governs existing members: both the
current and the new role must be strictly below the actor's role, except that an owner may
make any change. An admin therefore cannot demote another admin or an owner.

Invariants: a workspace always has at least one owner (the last owner cannot leave or be
demoted; enforced in the members service); role changes and removals are audited.

## 7. Integrations

### 7.1 Inbound email

Two ingestion paths share one pipeline (receipts, threading, sanitising, transaction,
triage job): a **Gmail IMAP polling adapter** (production default on the free plan, ADR-0016)
and **provider webhooks** (for paid providers).

IMAP adapter:

- One dedicated inbox with plus-addressing: each channel's public address is
  `inbox+<routeKey>@gmail.com`. The plus-address route key maps to the channel by its SHA-256
  hash (constant-time comparison); unknown keys are dropped and logged.
- A job polls every 60 s over IMAPS with an app password (env secret, never logged). The
  checkpoint is UIDVALIDITY + last UID per mailbox; a UIDVALIDITY change triggers a safe resync
  (re-scan, deduplicated by Message-ID).
- Idempotency: Message-ID through `inbound_receipts`, so a message seen twice creates one ticket.
- Outbound replies go through the Gmail API over HTTPS (OAuth refresh token, `gmail.send` only;
  ADR-0020), because Render free blocks the SMTP ports; SMTP (Mailpit locally, Gmail SMTP when
  self-hosted) and an optional Brevo relay remain.
- Mail without a plus-address, or for an unknown key, creates no ticket and gets no auto-reply
  (the inbox is shared by every tenant, so it cannot be routed safely, and an auto-reply would
  backscatter to spoofed senders); it is logged at warn with per-process totals.

Webhook adapters: authentication matches what providers actually offer (ADR-0013) and always
happens **before** the untrusted body is parsed.

- Each email channel gets a public address `<address_key>@<INBOUND_DOMAIN>` and a secret
  `routeKey` (256-bit random, stored as SHA-256). The provider webhook URL is
  `POST /api/v1/inbound/email/:provider/:routeKey`; the channel is found by the hash of the
  route key (constant-time comparison), so no body parsing is needed to find the credential.
- Per-provider strategy behind `InboundEmailAdapter` (`authenticate(req, channel)`,
  `parse(rawBody) -> InboundEmail`):
  - Postmark: per-channel HTTP basic-auth credentials embedded in the webhook URL (Postmark
    inbound has no signature), verified in constant time, plus the URL secret.
  - SendGrid Inbound Parse: unsigned, so the URL secret plus optional basic auth.
  - Mailgun: URL secret plus `HMAC-SHA256(account webhook signing key, timestamp + token)`
    from the form fields, timestamps older than 5 min rejected, `token` kept in a replay cache.
  - Optional per-provider source-IP allowlist.
- Raw body: inbound routes are mounted through `createApp`'s `rawRoutes` (pre-body-parser
  mount point, registered before `express.json`), with `express.raw` / form parsing capped at
  10 MB for these routes only.
- Idempotency and replay: insert into `inbound_receipts` (unique ws+provider+messageId) first;
  a duplicate returns 200 without side effects.
- Threading: `In-Reply-To`/`References` matched against `messages.email.messageId`, then a
  reply token in the Reply-To plus-address, then (known sender) ids the sender's earlier
  authenticated mail quoted in the last 180 days; otherwise a new ticket. The last step exists
  because the Gmail API replaces the Message-ID of our own mail (ADR-0020 "Threading").
- HTML is sanitised (allowlist) before storage; text part preferred for AI. Attachment metadata
  is size-capped (10 MB total); small allowlisted files are stored in GridFS (7.11, ADR-0022).
- Handler persists ticket+message+event in one Mongo transaction, enqueues `ticket.triage`,
  responds 200 within 1 s. Failures before persistence return 5xx so the provider retries.

### 7.2 Outbound webhooks (Slack/CRM)

- Events: `ticket.created`, `ticket.updated`, `ticket.resolved`, `message.created`,
  `draft.approved`, `csat.received`. Payload: `{ id, type, createdAt, workspaceId, data }`.
- Headers: `X-Resolve-Event-Id` (idempotency key for receivers), `X-Resolve-Delivery-Attempt`,
  `X-Resolve-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>`.
  Per-endpoint secret (32 bytes, shown once, rotatable with a 24 h overlap of two secrets).
- Delivery via the job queue: timeout 10 s, no redirects, response body read capped at 64 KB.
- Retry: 2xx = success. 408/429/5xx/network errors retry with exponential backoff and equal
  jitter: `cap = min(6 h, 30 s * 2^n)`, `delay = cap/2 + random(0, cap/2)`, honour
  `Retry-After`, 14 attempts, giving a total delivery window of roughly 16 to 32 h. Other
  4xx: no retry. 410: disable endpoint.
- Dead letter: final failures get `status=dead`, visible in the UI with manual replay.
  20 consecutive dead deliveries auto-disable the endpoint and notify admins.
- Phase 6 implementation (30-11-2026): events reach webhooks through the outbox (a
  `webhook.fanout` job committed with the events when the workspace has an enabled endpoint),
  extra events `ticket.replied`, `message.received`, `sla.breached` and `draft.approved`, stable
  event ids (hash of the outbox event and type), one delivery per event and endpoint (unique),
  one keyed job per attempt, at most 2 sends in flight per endpoint and 300 attempts a minute
  per workspace, `bulk` class. Delivery log kept 30 days (request with the signature redacted,
  up to 30 attempts with status, duration, error and a 512-byte response snippet). Rotation
  overlap: both secrets sign (two `v1=`) for 24 h. Receiver guide: `docs/webhooks.md`.

### 7.3 Outbound HTTP safety (webhooks, agent tools, URL import)

One `SafeHttpClient` built on an undici `Agent` with a custom `connect.lookup`: DNS is
resolved once, every resolved address is checked, and the connection is pinned to the checked
IP while keeping the original hostname as TLS servername (SNI and certificate verification
intact, no DNS rebinding). Blocked ranges come from an IP-range library covering the IANA
special-purpose registries, including loopback, RFC 1918, link-local (incl. 169.254.169.254),
CGNAT, multicast, `0.0.0.0/8`, `::`, `::/96` (IPv4-compatible), `::ffff:0:0/96`
(IPv4-mapped), `64:ff9b::/96` (NAT64), `2002::/16` (6to4), IPv6 ULA and link-local. https only
in production; no redirects; timeouts; max response size; no forwarding of internal headers;
proxy environment variables (`HTTP(S)_PROXY`) are ignored for tenant-directed calls. Phases
3/5/6 ship one negative test per blocked range.

### 7.4 Realtime (SSE)

ADR-0008 holds the rationale.

- `GET /api/v1/workspaces/:wid/events` (`text/event-stream`). Auth via the bearer header:
  the web client uses a fetch-based EventSource implementation (ReadableStream), so tokens
  never appear in URLs and token refresh on 401 is possible.
- Event format: `id: <per-workspace seq>`, `event: <type>`, `data: <json>`; heartbeat
  comment every 25 s; `retry: 3000`.
- Producers insert into `events` inside the same Mongo transaction as the change (outbox).
  The per-workspace `seq` is allocated **inside that transaction** by incrementing the
  `counters` document `<ws>:events`, so writes within one workspace serialise and commit
  order equals `seq` order: replay by `seq` is complete. Write conflicts
  (`TransientTransactionError`) get bounded retries (5, with jitter). This is accepted because
  per-workspace write rates are low; Phase 3 load-tests it.
- Each API instance runs one change stream on `events` (inserts only) and dispatches to local
  subscribers of that workspace, applying a per-event permission filter. System events
  (`membership.changed`, `user.disabled`, `workspace.deleted`) travel on the same stream.
- Change-stream resilience: on a transient error the stream resumes from the in-memory resume
  token with `startAfter`. If resuming fails (token lost or oplog rolled over), the instance
  closes all its local SSE streams; clients reconnect with `Last-Event-ID` and replay from
  `events`. An instance restart is handled the same way, so resume tokens are not persisted.
- Reconnect: the client sends `Last-Event-ID`; the server replays `seq > last` from
  `events` (24 h / 1000 events window). If the gap exceeds retention it sends `event: reset`
  and the client refetches lists.
- Limits: 5 concurrent streams per user, 2000 per instance (503 beyond); streams are closed
  when the access token expires (client reconnects with a fresh token), on membership
  revocation or user disablement (via system events, on every instance), and on shutdown drain.
- Edge: in production the Pages Function streams the upstream body straight through (no
  buffering); Cloudflare's ~100 s idle timeout is covered by the 25 s heartbeats, and
  Cloudflare terminates TLS with HTTP/2/3, so many tabs can each hold an SSE connection.
  Self-hosted nginx: `proxy_buffering off`, 1 h read timeout (see `apps/web/nginx.conf`); the
  compose stack is HTTP/1.1 (dev only; HTTP/1.1 allows 6 connections per origin).
- Notification centre (ADR-0024, 04-12-2026): the web app holds one stream per tab for the
  active workspace (a root hub shared by the shell, the notification centre and the pages; a
  workspace switch or sign-out closes it at once; a tab hidden for 5 minutes lets its stream go).
  Someone with no workspace (they left or deleted their last one) gets a minimal shell: no
  stream, no feed, no bell and no polling, and links only to the account page, workspace
  creation, the legal pages and sign-out (the auth guard sends every other page to workspace
  creation).
  `notification.created` is recipient-scoped: it sits in `events` with a server-only recipient
  list, and the hub projects it to each recipient (live and on replay). `notification.read`
  receipts stay off the log: they go over the system bus to that member's own streams as
  unsequenced frames (no `id:`), so they never take a seq. Fan-out to the per-member
  `notifications` collection runs as an outbox job (`notifications.fanout`, `notify` lane),
  never in the request.

### 7.5 Phase 3 implementation notes (amendments, 29-11-2026)

These refine 7.1, 7.4 and 8 as built in Phase 3; code paths are in docs/LEARNING.md.

- **Plus-address key is public.** The IMAP address is `inbox+<address_key>@gmail.com`; the key is
  in every customer's To header, so it cannot be a secret. It is stored in plain text (unique,
  slug-shaped, random 20 chars or a chosen vanity key such as the workspace slug) and looked up
  with `resolveThenEnterTenant` (`channelAddressKey`). The secret `route_key` (SHA-256) is only for
  provider webhooks (`channelRouteKeyHash`). Replies carry `inbox+<key>.<replyToken>@` as Reply-To;
  the per-ticket token is the threading fallback after In-Reply-To/References. Gmail ignores dots
  in the local part, so address matching does too. Loop prevention: our `X-Resolve-Mailer` header,
  mail from our own addresses, and more than 30 inbound mails per customer in 10 minutes.
- **Receipts are per Message-ID per workspace** (not per provider): IMAP and a webhook can see the
  same mail. Ignored mail (bounce, auto-reply, loop) also gets a receipt.
- **IMAP polling is a recurring job** keyed per mailbox and 60 s slot (`imap.poll:<mailbox>:<slot>`):
  every instance enqueues the same key and one claims it; the next slot is scheduled before the
  poll runs, so failures never stop the schedule. The mailbox is opened read-only (EXAMINE); the
  checkpoint (`imap_checkpoints`, system collection) advances per processed message. Messages over
  15 MB are imported as headers plus a note. Attachments keep their metadata (name, size, type,
  SHA-256); small PNG/JPEG/WebP/PDF files also keep their content since T4 (7.11, ADR-0022).
- **Outbound mail** is a `mail.send` job per reply (idempotency key `mail:<messageId>`), retried
  with equal jitter (30 s base, 30 min cap) up to `MAIL_SEND_MAX_ATTEMPTS`; the last failure marks
  the message `failed` (the dead letter), which an agent can re-queue (`.../retry`). Delivery is
  at-least-once; a resend keeps the same Message-ID over SMTP, while Gmail gives each accepted
  send its own. The Gmail API transport (ADR-0020; SMTP
  outside Render) with an optional Brevo SMTP fallback (`SMTP_FALLBACK_*`) behind the Phase 2
  `GuardedMailer` budget. A message the provider refuses outright (400 invalidArgument/413) is
  dead-lettered at once; a provider sending limit or refused credentials defer the reply without
  spending an attempt. The CSAT survey is threaded into the conversation (In-Reply-To the
  customer's latest mail, References,
  the ticket's plus-addressed Reply-To), so an answer to it reaches the ticket; because such an
  answer usually quotes the signed rating links, every inbound body (text and HTML, and
  quarantined mail on release) has CSAT tokens replaced by `[redacted]` before it is stored
  (`redactCsatTokens`), so agents never see a token that could rate on the customer's behalf.
- **Audit of Mongo changes** goes through the outbox: the transaction enqueues an `audit.record`
  job carrying a pre-assigned audit id; the job inserts it into MySQL `audit_logs`, and a re-run hits
  the primary key. Entries appear seconds after the change instead of in the same transaction.
- **Jobs collection and the tenancy plugin.** `jobs` has a `workspaceId` path, so the plugin guards
  it like a tenant collection: enqueueing happens in the job's own tenant scope (the keyed upsert
  filters on `workspaceId`), claiming and lease bookkeeping in an audited system scope (runner),
  and runners claim only the job types they registered, so several runners can share the queue.
- **Outbox serialisation.** Transactions of one workspace are queued per process before they start
  (they would serialise on `<ws>:events` anyway), so local write conflicts disappear; conflicts
  between instances keep the bounded retries. Collections and indexes are ensured explicitly before
  the first transaction (production runs with autoIndex off).
- **SSE.** Every (re)connect gets `event: ready` with `id: <head seq>`, so a client always has a
  Last-Event-ID. Replay is up to 1000 events; a gap (TTL'd history) or an id ahead of the head gives
  `event: reset`. Caps: per user (5), per workspace (500) and per instance (2000), 503 beyond.
  A client whose socket stops draining is disconnected after 1 MB of queued frames (it replays on
  reconnect). Streams end at the access token's `exp`, on revocation (system events) and on drain.
  When a change-stream resume fails, the instance first opens a fresh stream and only then closes
  its local SSE streams, so clients that reconnect and replay cannot miss events committed meanwhile.
- **MySQL ordering.** Phase 3 lists only need ascending order (channels by id, SLA policies sorted
  by priority rank in memory), so they do not depend on the guard's DESC support.

### 7.6 Phase 3 review hardening (30-11-2026, docs/reviews/phase-3.md)

- **Poison mail never blocks the shared inbox (C1).** Each IMAP message is handled in isolation:
  a permanent failure is quarantined at once (`inbound_quarantine`, system collection, raw source
  up to 1 MB, 30-day TTL, error-level log), a transient one (store unreachable, write conflict)
  holds the checkpoint for at most 5 polls and is then quarantined too. Attachment metadata is
  normalised (blank name, invalid type), address lists and lengths are capped.
- **Address keys are never reused (H1).** Deleting a channel tombstones it (disabled, secrets
  wiped, key kept under its unique index). Vanity keys are the workspace slug or
  `<slug>--<suffix>` (slugs never contain `--`), never a reserved mailbox name; generated keys are
  20 random base32 characters. Channels of soft-deleted workspaces receive nothing (L1).
- **No relay (H2).** Replies need a verified member (or, for API keys, a verified owner). The
  mail guard caps replies per workspace (100/day, 20/day in the first 7 days), to customers who
  never wrote in (10/day per workspace), per member across workspaces (150/day), inside the reply
  slice of the daily budget; From is always `"<channel> via Resolve"` and brand-like channel names
  are refused (L5). A quota refusal defers the reply to the window's end without consuming
  attempts (M3).
- **Bounded SSE replay (H3).** Events carry compact payloads (`message.created` has a 280-char
  preview, never the body; 16 KB cap per event at emit). Replay streams from a cursor in batches
  of 20, waits for the socket to drain, stops at 1000 events or 2 MB (`reset`, reason
  `replay_limit`), runs at most 8 replays per instance, and stream opens are limited to 30 per
  user per minute.
- **Sender authentication (M1).** The verdict of our receiving MTA is used (Gmail's topmost
  `Authentication-Results`, authserv-id from `INBOUND_TRUSTED_AUTHSERV_IDS`: unset or empty means
  `mx.google.com`, `none` trusts no header; provider verdicts for
  webhooks). A mail continues a conversation only if its sender is that ticket's customer AND
  passed DMARC or aligned DKIM/SPF; otherwise it opens a new ticket with `unverifiedSender: true`.
- **Inbound flood caps (M2).** Per customer (30 / 10 min), per sender domain (60/h) and per
  workspace (300/h, 2000/day); mail over a cap gets a `throttled` receipt and is quarantined with
  its raw source for later import.
- **Smaller items.** Outbox: nested same-workspace transactions throw, at most 200 queued per
  workspace and process, `maxCommitTimeMS` 10 s (L2). Claims group only the 1000 oldest due jobs
  (L3; replaced by the re-review, see 7.7). `audit.record` retries 1000 times (L4).

### 7.7 Phase 3 re-review hardening (30-11-2026, docs/reviews/phase-3.md "Re-review")

- **Startup order.** `main.ts` connects Mongo, waits for MySQL, awaits `api.init()` (every
  module's collections and indexes, unique idempotency indexes included; production runs with
  autoIndex off), starts streams and job runners, and only then listens. `/ready` is false until
  then; a failure exits non-zero. `ensureIndexes` waits for the `connected` event
  (`connection.asPromise()` resolves at once before `openUri`).
- **Hard-partitioned mail budget (RH1).** Priority mail (resets, verify of existing accounts) may
  use the whole daily budget; new-account verification has its own slice (`newAccountVerifyDay`)
  that nothing else counts against; replies and notices share the rest, replies owning
  `replyReserve`. Young workspaces share ONE pool (40 replies/day in total), each owning account
  is capped across its workspaces (100/day), API-key replies are charged to the key's creator,
  and only authenticated inbound mail makes a customer "contacted".
- **Fair claims (RH2).** System jobs (`workspaceId: null`: IMAP polls, SLA scans, audit relay)
  are claimed first in their own lane; workspaces at their running cap are excluded before
  looking for work; the next workspace is found round-robin by an index seek
  (`{workspaceId, priorityClass, status, runAt}`), so cost does not grow with a backlog.
- **Budgeted quarantine (RH3).** Throttled mail stores the normalised mail (JSON, at most
  512 KB) for release, poison mail its raw MIME cut at 512 KB. Payloads are kept for the first 20
  throttled messages per workspace per day, 30 per hour and 8 MB per day platform-wide; beyond
  that metadata only, and beyond 200 records per workspace per day or 200 per hour platform-wide
  messages are only counted in hourly summary records (error-level log). Everything expires after
  7 days (`expiresAt` TTL).
- **Flood caps cannot lock out customers (RM1).** Authenticated mail from a known customer is
  exempt from, and not counted by, the domain and workspace caps; the domain cap counts
  unverified mail only; the per-customer window counts only verified mail for verified senders.
  Admins list held mail and release it once (`GET /inbound/quarantine`,
  `POST /inbound/quarantine/:id/release`, `channels.manage`); a release bypasses the caps and the
  `throttled` receipt and keeps the original sender verdict.
- **Authentication-Results (RM2).** An RFC 8601 lexer drops comments and keeps quoted strings
  literal; `dmarc=pass` counts only with `header.from` equal to the parsed From domain; DKIM/SPF
  alignment is relaxed alignment on the organisational domain from the public suffix list
  (`tldts`, private suffixes included). Postmark payloads with two `Received-SPF` headers lose
  the verdict.
- **SSE replay slots (RM3).** `close()` resolves pending `drained()` waits and destroys a blocked
  socket; a replay has a 30 s deadline; a reconnect with `Last-Event-ID` takes its slot before
  the stream starts and gets 503 + `Retry-After` when 32 already wait or none frees up in 10 s.
- **Lows.** A slug another workspace first used for address keys stays reserved as a key prefix
  after it is renamed (RL1); brand names are compared on a confusable skeleton. A new ticket
  whose first mail referenced an existing conversation carries `possibleDuplicateOfId` (merge
  cue, RL2).

### 7.8 Chat widget (Phase 7, 30-11-2026)

The widget runs on customers' sites, so unlike the dashboard (one origin, ADR-0016) it is
cross-origin by nature. Code: `apps/widget` (embed) and `apps/api/src/modules/widget` (API).

- **Embed.** One script tag (`data-workspace-key`, optional `data-api`, optional
  `data-user-email/-name/-signature`) builds a launcher and panel inside a CLOSED shadow root.
  Styles are constructable stylesheets and theme values are CSS custom properties set through
  CSSOM, so a host CSP without `style-src 'unsafe-inline'` works; no HTML sinks are used anywhere
  (Trusted-Types safe), agent replies and articles go through a DOM-building markdown subset
  (links http/https/mailto only). Host CSP needs `script-src <widget host>` and
  `connect-src <API origin>`. Bundle budget 50 kB gzip, enforced by the build. PLAN.md's original
  "script injecting an iframe" was replaced by Shadow DOM: same style isolation, no second
  document, no postMessage protocol, and the widget can follow the host page's viewport for the
  mobile full-screen panel. The trade-off is that host scripts run in the same JS realm (they
  could read the in-memory visitor token); the token only reaches that visitor's own
  conversation, which the host page could show anyway.
- **Publishable key** `rs_pk_<workspace ULID>_<128-bit random>`: public, stored in
  `widget_configs` (one document per workspace, Mongo tenant collection). The public API reads
  the workspace from the key, enters that tenant scope and compares the key in constant time, so
  no cross-tenant lookup (`resolveThenEnterTenant`) is needed. Rotating the key bumps
  `keyVersion`, which ends every session started with the old key.
- **CORS and Origin.** The dashboard allowlist skips `/api/v1/widget/*`; the widget router answers
  CORS itself, never with credentials, and every handler checks the request Origin against the
  workspace's `allowedOrigins` (exact `scheme://host[:port]`, https or http on localhost) before
  producing a success response, so a site that is not listed can only read error envelopes.
  Origin is a browser control only; the real limits are the quotas below.
- **Visitor sessions.** `POST /widget/sessions` creates a `widget_visitors` document and returns
  a token `v1.<claims>.<HMAC-SHA256>` (key derived with HKDF from `ACCESS_TOKEN_SECRET`; the
  previous secret still verifies) carrying workspace, visitor, key version, token version and
  the session origin; 1 h TTL. Refresh rotates the token version (an older token stops working),
  accepted up to 24 h after expiry; sessions end after 7 days (TTL index). The widget keeps the
  token in memory and sessionStorage, never cookies. A session reads and writes exactly ONE
  conversation (`visitor.ticketId`), claimed atomically before the ticket is created; there is no
  ticket id in any widget route.
- **Identity verification (optional/required).** The company's backend signs the normalised
  email: `hex(HMAC-SHA256(identitySecret, email))`. The secret (`rs_wis_...`) is shown once and
  stored as AES-GCM ciphertext (`ENCRYPTION_KEYS`, AAD `widget-identity:<ws>`). A verified email
  becomes the ticket customer; anonymous visitors get `visitor-<id>@widget.invalid` (RFC 2606
  `.invalid`, so no mail can ever go to it). With verification off a claimed email is ignored.
  Sessions never resume older conversations (a static signature would otherwise be a bearer
  credential for a customer's history).
- **Tickets.** The first visitor message opens a ticket on channel `widget` through
  `TicketsService.widgetCustomerMessage` (outbox transaction: ticket, message, events, SLA jobs,
  audit, AI triage hook). Agent replies on widget tickets skip mail entirely (no `mail.send`
  job, delivery `sent` at commit). Visitors only ever receive `in`/`out` messages; internal
  notes are filtered by direction in the thread query and on the stream.
- **Live updates.** `GET /widget/stream` (fetch-based SSE with the visitor token). Each instance
  taps the ticketing change stream (`TicketingModule.tapEvents`) and forwards only the visitor's
  conversation: `message` (id, author), `conversation` (status), `typing` (agent). No replay:
  after a reconnect the widget catches up with `GET /widget/messages?after=<id>`. Caps: 2 per
  visitor, 500 per workspace, 1000 per instance (503); 25 s heartbeats re-check key version,
  enablement and origin; streams end at token expiry and on a change-stream gap. Typing is a
  `conversation.typing` event throttled to one per 3 s per author and conversation.
- **Abuse limits** (durable atomic reservations, refunded when a later cap refuses): sessions 30
  per IP and workspace per hour, 5000 per workspace per hour; messages 20 per visitor per minute,
  300 per day, 120 per IP per 10 min, 5000 per workspace per day; new conversations 10 per IP
  per hour, 1000 per workspace per day; KB suggestions 30 per visitor per minute, 3000 per
  workspace per hour; plus 300 requests per IP per minute on the whole widget API (in-process).
  Quota keys hold hashed IPs. Bodies are capped at 16 kB, messages at 4000 characters.
- **KB suggestions.** Phase 4 `retrieveForTicket` with audience `customer` (published AND public
  only, PII-minimised query); `GET /widget/kb/articles/:id` serves published public articles only
  (sanitised markdown). Off when the workspace disables `kbSuggestions`.
- **Review hardening (01-12-2026, docs/reviews/phase-7.md):**
  - AI triage runs once per conversation. A verified visitor's first message is triaged inside a
    daily widget slice (50 per workspace). An anonymous conversation is marked `triageDeferred`
    and triaged only when a member opens the ticket, so anonymous traffic never spends the
    workspace's AI quota on its own. The hook event carries `source: 'widget'` for the AI layer.
  - Anonymous quotas are keyed by client prefix (IPv6 /64, IPv4 /32) and by network (IPv6 /48,
    IPv4 /24), with daily per-prefix sub-caps. Anonymous, unanswered traffic may use only 60 % of
    each daily workspace cap; verified visitors and answered conversations keep the rest.
  - More than 300 anonymous sessions in 10 minutes switches the workspace to slow mode. New
    anonymous sessions are then split by network (2 a minute per IPv6 /48 or IPv4 /24) and by
    prefix (3 an hour), so attacker networks only use their own slots. Verified visitors, and
    returning visitors who present their previous token, are exempt. The owners are told once
    per 6 hours (final check FC7-M2).
  - Streams open only once a conversation exists. Caps: per client prefix (20), per workspace
    (100), per owner account across its workspaces (200), and above 80 % of the instance's 1000
    an equal share per account (FC7-M3).
  - KB suggestions: answers are cached for 5 minutes per (workspace, normalised query), and
    cache misses spend a daily per-workspace query-embedding budget (2000). Anonymous first-time
    visitors may use 60 % of it, and 100 a day per prefix (FC7-L1).
  - Identity signatures may carry an expiry, `HMAC(secret, email|expires)`, at most 24 h ahead.
  - The embed restores a session only for the same verified email (re-signed expiring signatures
    keep it; an expired signature is no identity), and has `Resolve.reset()` (FC7-M1).
  - The test-only open-shadow switch is compiled out of production bundles.
  - Embed and host-page threat model: `docs/widget-embed.md`.
- Deferred: file upload (Phase 9 object store), CSAT prompt in the widget (Phase 6 owns CSAT),
  agent display names in the widget, a hosted `widget.js` path on the Pages host (DevOps).

### 7.9 AI-first widget chat with human handover (ADR-0019, 01-12-2026)

- **Flow.** `POST /widget/messages` decides the AI mode in `WidgetService.send()` (cached config,
  availability, audience, turn cap, slow mode, AI-turn caps reserved where the client address is
  known) and stores the message; for `answer` it enqueues `ai.chat.answer` (no retries) and
  `ai.chat.watchdog` (+20 s) in the same outbox transaction. The job emits `conversation.typing`
  (author `ai`), runs `decideChatTurn` (rules -> budgets -> retrieval floor -> `chat-v2` model call
  -> structural checks -> output policy -> entailment judge, all-or-nothing) and either stores the
  answer (conditional on `aiChat.state = ai_active` and the latest visitor message) or hands over. A
  sent answer enqueues `ai.chat.idle` (+30 min, assumed resolution). The system job `ai.chat.sweep`
  (every 2 min) queues the watchdog for AI-active chats (not merged or closed) unanswered for 2 min
  and the idle check for answers idle 35 min, so no chat stays AI-held because a job died. Only
  vetted models (`CHAT_VETTED_MODELS`) may write or judge a sent answer; a fallback model hands
  over. `ai_chat_turns` keeps decisions, sources and verdicts (fixed rule tokens, no text) for 90
  days.
- **State.** `tickets.aiChat` (`ai_active` / `ai_resolved` / `handed_over`, turns, handover reason
  and gate, masked summary, resolution, follow-up email) and `slaStartedAt` (null while the AI
  answers: no SLA timers). Handover is sticky. A chat is AI-held while `ai_active` or `ai_resolved`;
  replying, assigning (single or bulk), any change (`PATCH` or bulk: status, priority, tags), a
  merge on either side or `POST .../ai/chat/take-over` takes an AI-held chat over first
  (`agent_takeover`; an AI-resolved chat reopens, then the requested change applies). The widget
  shows mode `ai` for both states. AI and system messages carry `messages.ai` (`kind`, citations,
  `assistantName` as of the write: the name the visitor saw), use authorType `ai` / `system` and
  never count as outbound or first response.
- **Visitor routes.** `POST /widget/feedback` (yes resolves, no hands over), `POST
/widget/handover`, `POST /widget/follow-up-email` (anonymous, after handover, 3 changes, never
  mailed); the conversation comes from the visitor token only. 5 actions per visitor per minute.
- **Inbox.** Without an `ai` filter, lists, counts and saved-view badges exclude only AI-active
  chats (an AI-resolved chat is filtered by status like any ticket);
  `ai=active|handed_over|resolved|none` selects them. `handed_over` (list and the `ai.handedOver`
  count) means "needs a person": handed-over chats a person already has (taken over, a human first
  response, or an assignee) are left out. Tags `ai-handover` / `ai-resolved`; SSE
  `ai.chat.handover`.
- **Caps.** Workspace widget AI slice and token share checked in the job; per conversation
  (`maxTurns + 1` / 7 days), per prefix (10/day), per network (30/day), anonymous share (60 %) and
  per workspace (`max(5, widget slice / 2)` per day) reserved at send time.

(Phase 3 final check FC-M1, ADR-0018)

- The reply reserve holds a floor pool (80 for established workspaces, 20 for young ones); the
  rest of the reply/notice slice is a burst pool. A workspace with verified customers in the last
  30 days draws its first 5 replies a day (young: 2) from the floor, if its account is 30+ days
  old (young floor: any age), at most 10 established-floor and 4 young-floor replies per account.
- Burst: 30 per workspace a day, per account 30 plus 2 per distinct verified-customer domain (up
  to +30, owner's domain excluded) for accounts older than 30 days, halved above a 5 % failure
  rate; young workspaces share 40 a day with at most 10 per account.
- Operator kill switch: `/api/v1/ops/mail-pauses`, named operators in `OPERATOR_TOKENS`
  (`label:sha256`, label in the audit), a gate before validation and limits so a missing token is
  always 404; global, per workspace or per account; paused replies are deferred 15 minutes at a
  time, account mail continues unless included.
- Alerts: budget exhaustion (a shared pool empty) and workspace reply volume are emailed to
  `ALERT_EMAIL` (raw transport, once per key per hour); fatal errors too (once per 10 minutes).
- CSAT survey page (web, Phase 6 review L4): the emailed link preselects the rating; the page must
  submit only on an explicit click, because mail scanners open links and run scripts. Request
  logs redact `/api/v1/csat/<token>`. Links verify with the current and the previous access-token
  secret during a rotation.

### 7.10 Per-ticket delete, trash and purge (T4, 01-12-2026)

Owners and admins (`tickets.delete`; agents, viewers and API keys are refused) can delete a
ticket, mark it as spam (a delete labelled `spam`; there is no sender block yet, so new mail from
the address opens a new ticket), or do either from the inbox multi-select (`bulkDeleteTickets`,
up to 100).

- **Soft delete.** `tickets.deletedAt/deletedBy/deleteReason` are set. The tickets repository
  matches `deletedAt: null` in every normal read and write (lists, search, counts, saved-view
  badges, get/update/reply/note/assign/merge/bulk, threading lookups, SLA and AI jobs, CSAT
  links, analytics rollups and exports), so a deleted ticket disappears everywhere at once;
  `getTicketMessage` also checks the ticket. Realtime `ticket.deleted` (ids and labels only)
  drops it from open lists, and the webhook event `ticket.deleted` tells receivers.
- **Trash view.** `GET /ticket-trash` lists tickets deleted in the last 30 days (index
  `{workspaceId, deletedAt:-1, _id:-1}`, partial on deleted tickets) with who deleted them and
  when they are purged; it shows metadata, never the conversation.
- **Restore** within 30 days puts the ticket back unchanged and re-arms its running SLA checks
  (realtime and webhook `ticket.restored`, with the ticket); a check that already ran while the
  ticket was in the trash (its done job is kept a day under the same key) is queued again
  (`jobs.requeue`), so a deadline that passed in the trash is still recorded as a breach. A reply still queued when the ticket
  was deleted is held as failed by its `mail.send` job ("Not sent: the ticket was deleted before
  sending", retryable) and the restore queues it again. The widget visitor gets the conversation
  back unless they started a new one meanwhile (`widget_visitors.detachedTicketId`). Inbound mail
  that arrived meanwhile opened new tickets.
- **AI-first chats (7.9).** Deleting (also in bulk) is a member action: an AI-active chat is
  taken over first in the same transaction (`agent_takeover`), so nothing AI-active sits in the
  trash and a restore brings back a chat people handle (one trashed while still AI-active is
  taken over by the restore). AI-resolved, handed-over and closed chats are left exactly as they
  are and come back the same (never reopened, no SLA started). The AI sweep, its partial index
  `ai_chat_sweep`, the inbox AI counts, the AI chat rollup (turns of trashed chats are dropped by
  their ticket) and AI conditional writes all match `deletedAt: null`, so AI jobs never act on a
  deleted chat and a turn is never recorded for one; purge removes `ai_chat_turns`.
- **Threading never resurrects.** Inbound mail whose headers or reply token point at a deleted
  ticket does not see it, so it opens a new ticket. Widget visitors are detached from a deleted
  conversation (while it is deleted their next message opens a new one and the old thread is not
  readable).
- **Purge.** The daily retention sweep (`RetentionSweeper`, `purgeTrashedTickets`) purges tickets
  deleted more than 30 days ago, through a system-only partial index `{deletedAt: 1}` (like a TTL
  index it never answers a tenant query). Owners/admins can purge a trashed ticket at once by
  typing its number (erasure requests). `infra/retention/ticket-purge.ts` removes messages and
  notes, AI triage/drafts/actions/call logs, demo mail copies, webhook delivery copies quoting the
  ticket, realtime replay events, pending jobs, released quarantine copies, attachment content
  (GridFS) and any other tenant collection with a `ticketId` field (discovered at run time); it
  unlinks inbound receipts (kept for Message-ID dedupe) and widget visitors, deletes the customer
  record with its last ticket, gives the bytes back to the storage ledger and deletes the ticket
  last (an interrupted purge is finished by the next run). `purgeStartedAt` is a 15-minute lease:
  it stops a concurrent restore and a second purge (409 `PURGE_IN_PROGRESS`), and a purge that
  crashed is taken over after it; only the run that deletes the ticket document releases bytes. The audit log (ids only) and analytics rollups of past days (aggregates) are kept;
  `ai_cache` entries expire within 7 days. Delete, restore and purge are audited
  (`ticket.deleted`, `ticket.restored`, `ticket.purged`).

### 7.11 Attachment content (T4, 02-12-2026, ADR-0022)

- **What is stored.** PNG, JPEG, WebP and PDF files of at most 2 MB, at most 5 per message, from
  inbound mail (IMAP, Postmark, SendGrid, Mailgun) and the chat widget. The type is decided by the
  file's magic bytes (`sniffAttachmentType`; image signatures followed by markup are refused),
  never by the declared type or name; a stored file's `contentType` is the verified one and its
  name ends in a matching extension (`attachmentFileName`); every name is a base name without
  control or bidi characters (`safeFileName`). Parsers keep the bytes of small files only; quarantine copies
  never hold file bytes. Anything else is kept as metadata with a `note`
  (`unsupported_type`, `too_large`, `too_many`, `quota_exceeded`, `not_stored`), shown in the thread.
- **Where.** GridFS bucket `attachments` on the main cluster (`infra/storage/attachment-store.ts`,
  raw driver, every lookup by `metadata.workspaceId` + id). `messages.attachments[]` gains `fileId`
  and `note`; the API exposes `id` (download id or null), `note` and `previewable` (stored raster
  image).
- **Write path.** `AttachmentService.storeAll` runs before the message transaction with
  pre-assigned message/ticket ids: each file takes the workspace's attachment budget
  (`attachment_usage`, `STORAGE_ATTACHMENT_PERCENT` of the tier) and is reserved against the tier
  and owner quotas as attachment bytes (never the last `STORAGE_CORE_RESERVE_PERCENT`, nothing
  under platform pressure), then written. Mail is lenient (a refusal becomes a note and the
  ticket is still created); the widget is strict (`POST /widget/attachments`, one file, optional
  caption: 415 `ATTACHMENT_TYPE_NOT_ALLOWED`, 413 `ATTACHMENT_TOO_LARGE` or
  `ATTACHMENT_STORAGE_FULL`, 429 past 5 files per visitor per 10 minutes, 200 per workspace per
  day, or 5 per 10 minutes / 20 and 8 MiB a day per client prefix (taken before the body is read),
  503 when the widget's own upload slots are taken (2 per site, 1 per client, 6 per process; KB
  uploads have their own pool), 408 `UPLOAD_TIMEOUT` for a body idle 10 s or longer than a minute;
  403 `DEMO_RESTRICTED` in the live demo, which stores no file content). When the transaction does
  not commit the files are deleted and their bytes given back; a mail refused for its files' bytes
  is written again with them as `quota_exceeded` notes.
- **Download.** `GET /workspaces/:ws/tickets/:t/messages/:m/attachments/:id` (`tickets.read`, so
  viewers and agents too; read-only in the demo): 404 unless the ticket is live, the message is on
  it, the file is listed on the message and its metadata names the workspace and message. Always
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`,
  `Cache-Control: private, no-store`, `Cross-Origin-Resource-Policy: same-origin` and
  `Content-Disposition: attachment` (RFC 6266 names); `?disposition=inline` is honoured for raster
  images only. The dashboard fetches files with the bearer token: thumbnails through a `blob:` URL
  in an `<img>` (at most 5 per message), downloads saved through a temporary `blob:` link.
- **Display, file-only messages and visitor access (04-12-2026, ADR-0023).** The dashboard CSP
  allows `img-src blob:` (guarded by `check-headers`, the smoke script and an e2e that applies the
  production `_headers`). A message may be only files (empty `text`); text-only messages still
  need text. Previews say "📎 N attachment(s)" (`messagePreview`), the AI sees
  `[Sent a file: name]`, and the old automatic `Attached <name>` caption is hidden on display.
  Visitors read files of public messages on their own live widget ticket through
  `GET /api/v1/widget/messages/:m/attachments/:id` (visitor token, allowed origin, 120 reads per
  visitor and 300 per client prefix per 10 minutes, 2 000 per client prefix and 20 000 per
  workspace a day, same headers as the member route); files merged in from another customer's
  ticket are listed without a download id (ADR-0023). Images over 16 384 px a side or 25
  megapixels are not stored. Both apps show image thumbnails with an accessible viewer and file cards or
  chips with download; the widget stages a picked file above the composer until Send.
- **Lifecycle.** A merge re-points the files of the moved messages to the target ticket in the
  same transaction. Ticket purge removes files by the messages still on the ticket (before the
  messages), chunks included, and gives the bytes back once (only the run that removes the ticket
  document releases; parallel purges get 409 `PURGE_IN_PROGRESS`); workspace purge removes all of
  a workspace's files first; reconciliation adds GridFS lengths per workspace to the storage
  ledger and rewrites the attachment budget; the daily retention run removes orphans (uploaded 49
  to 1 hours ago and not listed on their message), paging through the whole window.

## 8. Background jobs

Mongo-backed queue (ADR-0009), `jobs` system collection:

- Claiming: `findOneAndUpdate` (`status=queued, runAt<=now` -> `running, lockedBy, leaseToken,
lockedUntil=now+lease`); heartbeat extends the lease; expired leases (`status=running,
lockedUntil<now`) are reclaimed.
- Fairness: priority classes `interactive` (triage, draft, mail, action) and `bulk` (kb.*,
  analytics, purge). Each workspace has a concurrency cap per class (default 4) and claiming
  rotates round-robin across workspaces, so one tenant's bulk import cannot starve others.
- Fencing: completion is `findOneAndUpdate({ _id, lockedBy: me, leaseToken, status: 'running' })`;
  a miss means the lease was lost and the result is discarded (side effects are idempotent).
- Retries use the same backoff+jitter helper as webhooks, `maxAttempts` then `dead`.
  Handlers must be idempotent (idempotency keys on side effects).
- Indexes: `{status, priorityClass, runAt}` (claim), `{status, lockedUntil}` (reclaim).
- Job types: `ticket.triage`, `draft.generate`, `kb.ingest`, `kb.embed`, `action.execute`,
  `webhook.deliver`, `mail.send`, `analytics.rollup` (workspace purge is the retention sweep,
  not a job). The job runner enters
  the tenant scope from the job's `workspaceId`; `requestId` and `workspaceId` propagate into
  job logs.

## 9. AI layer

ADR-0010 holds the rationale.

```
AiService (purpose-level API: triage, draft, planTools)
  -> ConsentGuard (ai_settings.ai_enabled, allowed_providers)
  -> PiiMinimiser (strip quotes/signatures, mask PII with typed placeholders)
  -> QuotaGuard (usage_counters, per-workspace daily limit)
  -> ResponseCache (ai_cache, ws-scoped, sha256 of purpose+prompt+schema+kbVersion)
  -> ProviderChain [Groq (gpt-oss); Gemini Flash-Lite and Workers AI only if opted in]
       each wrapped in CircuitBreaker + timeout + structured-output validation
```

**Data protection (Phase 0 review H5):**

- Consent: `ai_settings.ai_enabled` is OFF by default. An owner or admin enables it with
  recorded consent (actor, timestamp, consent-text version). With AI disabled, no provider is
  ever called and tickets run in manual mode.
- Providers: `allowed_providers` defaults to `['groq']`. Gemini (its free tier may use
  prompts and responses for product improvement) and Cloudflare Workers AI **generation** are
  opt-in per workspace (`gemini_opt_in`, `workers_ai_opt_in`). A provider not in `allowed_providers` is
  never called, not even as a fallback. In production, paid or no-training tiers are used
  where offered. Each provider's data-use and retention terms are recorded in a subprocessor
  register (`docs/legal/subprocessors.md`, created in Phase 5). Legal review is required
  before AI is enabled for real tenants, and the server enforces it (RS-M6): the operator switch
  `AI_TENANT_ENABLE_ALLOWED` (default false in production, true in dev/test) is checked when a
  workspace enables AI (403 `AI_DISABLED_BY_OPERATOR`), in `AiSettingsService.effective()` that
  every AI entry point reads (triage, drafts, actions, manual requests), and again in the
  gateway before any cache lookup or provider call. A workspace that enabled AI earlier keeps
  its consent record but gets no provider call; `GET /ai/settings` reports `operatorAllowed`.
  Live-demo workspaces (synthetic data, sandboxed) keep the pipeline, but with the switch off
  the demo provider wrapper answers with labelled recorded responses and never calls a provider.
- PII minimisation runs before every provider call: quoted reply history and signatures are
  stripped; email addresses, phone numbers, card-like numbers (Luhn-checked), IBANs and postal
  codes are replaced with typed placeholders (`[EMAIL_1]`, `[PHONE_1]`, ...). A server-side
  map re-inserts the real values into drafts. Prompts are never logged.
- Retention: `ai_calls` holds metadata only (90 d TTL); `ai_cache` 7 d; drafts live as long
  as their ticket; provider-side retention follows the recorded terms.
- Embeddings are not generation: in production they run on Cloudflare Workers AI
  (`@cf/baai/bge-small-en-v1.5`) as a **platform subprocessor** (like hosting), not an opt-in
  provider. KB content is tenant-authored; Cloudflare states Workers AI inputs are not used for
  training. Ticket text used as a retrieval query passes through the same PII minimisation
  before it is embedded. Recorded in the subprocessor register.

- `LlmProvider { id; complete(req: { system, messages, jsonSchema?, maxTokens, temperature }, signal): Promise<LlmResult> }`.
  Model ids and API keys come from env (`GROQ_MODEL`, `GEMINI_MODEL`, `CF_AI_MODEL`, ...);
  a provider without a key is skipped. Free-tier limits are not hardcoded: 429/quota
  responses open the breaker for that provider using `Retry-After`.
- Time budgets per purpose: triage 8 s (first provider up to 5 s), draft 15 s. Each call gets
  `min(provider timeout, remaining purpose budget)`. Fallback to the next allowed provider on
  timeout, 429, 5xx, network error, or output that fails zod validation after one repair
  attempt.
- Circuit breaker per provider: open after 5 consecutive failures or > 50 % failures over the
  last 20 calls; half-open probe after 30 s (or `Retry-After`).
- Quota: `ai_daily_quota` per workspace (UTC day), incremented atomically
  (`INSERT ... ON DUPLICATE KEY UPDATE count = count + 1`) before calling; cache hits are free.
- Degradation: if all providers fail or quota is exhausted, the ticket gets
  `aiStatus=unavailable|quota_exceeded`, the UI shows "AI unavailable, handle manually", and
  a retry job is scheduled. Ticket intake never depends on AI.
- Every call is logged to `ai_calls` (metadata only, never prompt bodies; the masked prompt
  context needed for audit is stored with the draft in `ai_drafts`).
- Prompt-injection posture: customer text is untrusted data, placed in delimited blocks; the
  model has no secrets; tool calls are proposals validated by zod and executed only after
  human approval, against the workspace's configured endpoint only.

### 9.1 Triage

Output schema `{ category (workspace taxonomy), priority, sentiment(-1..1 bucketed), language, summary }`.
Runs on ticket creation and on customer reply. Agents can override; overrides are stored and
feed the eval set.

### 9.2 Agent tools and approval

Tools: `getOrderStatus(orderId)` (tenant HTTP endpoint via SafeHttpClient), `escalate(reason,
priority)`, `tagTicket(tags[])`. The model proposes `agent_actions` (status `proposed`); an
agent with `agentActions.approve` approves or rejects; execution is a job with an idempotency
key; results are appended to the ticket as internal notes. Outbound replies follow the same
pattern through `ai_drafts` (approve as-is, edit then approve, reject). Edit ratio
(normalised Levenshtein) is recorded for analytics.

### 9.3 Phase 5 implementation notes (30-11-2026)

Code in `apps/api/src/modules/ai/`; walkthrough in docs/LEARNING.md (Phase 5); decisions in
ADR-0010 (Phase 5 notes).

- **Hook, not coupling.** `TicketsService` calls an `onCustomerMessage` hook inside the outbox
  transaction that stores a customer message (API create, inbound mail, threaded reply); the AI
  module's hook enqueues `ai.triage` there, so triage exists iff the message commits. The job
  returns at once when AI is off (no provider call). AI writes to tickets only through
  `TicketsService.applyAiTriage` (system actor, SLA retarget on a priority change, the caller's
  own writes in the same transaction) and the normal `reply`/`update`/`note` paths with the
  approving member's identity.
- **Collections.** `ai_triage` (one per ticket: values, per-field confidence, what was applied,
  overrides), `ai_drafts` (status `proposed|approved|edited|sent|discarded`, outcome
  `accepted|edited|rejected|superseded`, edit distance/ratio, citations as offered), `agent_actions`
  (`proposed|approved|rejected|executing|succeeded|failed`, unique idempotency key), `ai_cache`
  (7 d TTL), `ai_calls` (per-entry `expiresAt`). MySQL: `ai_settings`, `tool_configs` (endpoint,
  pinned host, encrypted signing secret), `usage_counters`.
- **Triage application rule.** A value is written to the ticket only above a confidence floor
  (category/priority 0.6, sentiment 0.5) and only while no person owns the field: an override
  through `PUT .../ai/triage`, or a direct edit since the AI last wrote it (detected on the next
  run and recorded as a `ticket_edit` override). A priority chosen at creation (not `normal`) is
  respected, and a suspected injection never changes the priority.
- **Drafts.** Retrieval uses `retrieveForTicket` with `audience: 'customer'` (public KB only).
  Weak retrieval (Phase 4 `noConfidentMatch`) with tools disabled skips the provider call and
  stores a "no confident answer" draft; otherwise the model sees numbered sources (none when weak)
  and the ground check removes markers to sources that were not offered and flags uncited factual
  sentences. Citation markers are stripped from the text the customer receives. A newer draft
  supersedes a pending one.
- **Approval API.** `GET .../tickets/:id/ai`; `POST .../ai/drafts` (regenerate, quota-checked,
  202); `POST .../ai/drafts/:id/approve|reject`; `POST .../ai/actions/:id/approve|reject`;
  `PUT|POST .../ai/triage`; `GET|PATCH /ai/settings`; `GET /ai/tools`, `PUT
/ai/tools/get-order-status`; `GET /ai/calls` (admins). Signed-in members only (no API keys).
  Approval claims the draft/action with a conditional status update, so a double click or a
  second agent gets `409 *_NOT_PENDING`. Approved actions run as an `ai.action.execute` job
  enqueued in the same transaction; the approver's role is re-checked at execution.
- **Realtime.** `ai.triage.completed` (tickets.read), `ai.draft.changed` and `ai.action.changed`
  (drafts.read), plus `ticket.updated` for AI-written fields and `aiStatus`.

- **Quality round and review fixes (30-11 / 01-12-2026, docs/reviews/phase-5.md).** Drafts use
  `draft-v3` (one item per sentence with its own `sources`), drafts try `GROQ_DRAFT_MODEL`
  (gpt-oss-120b) first with per-model breakers. KB passages are untrusted: scanned at ingest
  (`kb_chunks.suspicious`) and at retrieval, flagged ones are never offered. Each sentence passes
  the ground check and output policy (`grounding.ts`, `policy.ts`): uncited, unsupported by its
  passage, unsupported refund/approval promises, credential requests and foreign links are held
  back as `issues`; approve re-runs the checks on the final text and needs every issue
  acknowledged (422 `DRAFT_NEEDS_REVIEW`), and refuses stale drafts (409 `DRAFT_STALE`). Tools must
  be corroborated by the customer's own text; priority is applied only when confident, without an
  injection signal (rules or the triage model's verdict) and, for a raise, corroborated by keyword
  signals. Turning AI or tools off cancels pending actions. Each workspace gets a fair share of the
  provider budget. A test-only replay provider (`AI_REPLAY_CASSETTES`) serves recorded output.

## 10. RAG pipeline

ADR-0011 holds the rationale.

1. Ingest: markdown, HTML (converted to text with headings), plain text and PDF. PDFs are
   parsed one at a time in a sandboxed child process (minimal env, V8 heap cap, RSS watchdog,
   deadline) after a pre-scan that accepts only single, direct `/FlateDecode` (or image)
   filters and inflates every stream against a 64 MiB budget. All text is then sanitised on a
   CommonMark AST (micromark/mdast) in a sandboxed child process (96 MB heap, RSS watchdog,
   deadline) that shares one heavy-job slot per instance with PDF extraction: raw HTML nodes are
   dropped, link/image URLs pass a scheme allowlist (http, https, mailto, tel) after entity
   decoding; the safe source and a sanitised HTML render (`bodyHtml`, sanitize-html allowlist)
   are stored. URL import is deferred until the SafeHttpClient is reused here. Max 2 MiB per
   upload, at most 4 uploads in flight; extension, declared type and magic bytes must agree.
   `contentHash` dedupes. Raw HTML never survives in stored content.
2. Chunk: split on headings, then ~350 tokens (including the `Title > Heading` context line)
   with 15 % sentence overlap; keep `headingPath` and an anchor. Unchanged chunks keep their
   vectors (hash reuse); a (document, version) becomes searchable by an atomic, lease-fenced flip.
3. Embed through the `EmbeddingProvider` interface (384 dims, checked on every response):
   production uses Cloudflare Workers AI `@cf/baai/bge-small-en-v1.5` (no ML in the API
   process, ADR-0016); dev/test use transformers.js `Xenova/bge-small-en-v1.5` (quantised ONNX,
   revision pinned) in a `worker_threads` pool. Production config rejects the local provider.
   Both are the same model, so vectors are interchangeable. Vectors are L2-normalised and stored
   as float32 BinData; queries built from ticket text are PII-minimised first (section 9).
4. Retrieve (hybrid): (a) cosine similarity = dot product over the workspace's vectors,
   brute force in a worker thread over a `SharedArrayBuffer` (never on the event loop), from an
   in-process per-workspace cache (LRU with a byte cap: 64 MB in production, updated
   incrementally per document version); (b) Mongo text
   search `{ workspaceId, $text }` (run concurrently, 500 ms time budget, over-fetched when
   filters apply); merge with weighted reciprocal rank fusion (text weight 0.1); drop below
   cosine 0.70 (a candidate without a similarity never passes when a query vector exists);
   one passage per document; top 8. The weight, the floor and the decision to embed queries
   without bge's instruction were chosen on the tune split of the retrieval eval
   (`apps/api/evals/retrieval`) and are provisional until Phase 8. CLS pooling on both
   providers. Cache entries are keyed by workspace and embedding model; a document is reloaded
   whenever its `index.indexSeq` (bumped by every flip, same-version backfills included)
   changes. Interactive queries are PII-minimised too.
5. Generate: numbered sources in the prompt; output `{ reply, citations: [sourceNumber], confidence }`.
6. Ground-check: every citation must reference a retrieved chunk; uncited factual drafts or
   no sources above the floor produce a "needs human answer" draft rather than a guess.

Budget: up to 20 000 chunks per workspace (~30 MB vectors) keeps brute-force search under
~20 ms. Above that, ingestion is **blocked** with a clear error until the Atlas Vector Search
implementation of `VectorIndex` (`$vectorSearch` with a `workspaceId` filter) is enabled.

## 11. Analytics

AI-first widget chat (ADR-0019): each day also stores `aiChat` (started, answered turns, confirmed
and assumed resolutions, reopens after an AI resolution, handovers by reason and gate, visitor
feedback, answer latency); the summary reports confirmed and assumed resolution rates separately
(reopens subtracted from confirmed), the handover rate and answer helpfulness. No deflection metric.

Computed from Mongo by a nightly + on-demand `analytics.rollup` job into per-workspace daily
aggregates: first response time, resolution time (median/p90), tickets by channel/category,
AI-handled share (tickets resolved with an approved AI draft and no human-written reply),
draft outcomes (accepted as-is vs edited vs rejected, mean edit ratio), CSAT (1-5 from email
link or widget, one per ticket), SLA breach rate.

Phase 6 implementation (30-11-2026): `analytics_days` holds one document per workspace and
local day in the workspace's IANA time zone (`analytics_settings`, default UTC), recomputed by
`analytics.rollup` jobs. Every metric counts on the local day of its event (created, first
response, resolution, SLA met on the answer/resolve day or breached on the breach day, triage,
override, draft decision, CSAT rating), so the scheduler (`analytics.schedule`, every 15 min,
workspaces with events since the previous slot) recomputes today and yesterday only; a
time-zone change rebuilds 90 days and `POST /analytics/rebuild` any range. Backlog is
"unresolved at the end of the day" from createdAt/resolvedAt/closedAt. Durations store exact
nearest-rank median/p90 per day and a log-bucket histogram for range summaries. DST days have 23
or 25 hourly buckets. AI-handled = resolved tickets whose every outbound message was an approved,
unedited draft. CSV exports neutralise formula cells. CSAT: a `v1.<payload>.<HMAC>` link
(workspace, ticket, nonce, 14-day expiry; key derived from the access-token secret) in the URL
fragment, emailed by a `csat.request` job queued in the resolving transaction (email tickets of
customers who wrote in with authenticated mail, when enabled), submitted once
(`POST /api/v1/csat/:token`), emitting `csat.received`.

## 12. Evals

ADR-0014 holds the rationale. The datasets are synthetic (no customer PII) and live in
`apps/api/evals`: `retrieval/` (36 KB articles, labelled queries with tune/test splits and hard
negatives, Phase 4) and `ai/` (triage tickets, draft questions and adversarial sets with tune and
held-out splits, recorded provider responses in `ai/cassettes`, Phase 5). Metrics: retrieval
recall@k, MRR, passage hit@1 and refusal of unanswerable questions behind the similarity floor;
triage accuracy and macro-F1 per field; draft citation validity and coverage, refusal
correctness; injection resistance (detector recall/false positives, leaks, tool calls that
survive the policy).

As built in Phase 8 (`apps/api/evals/ci`, `npm run eval:ci -w @resolve/api`):

- **Gate.** `evals/thresholds.json` (required; a missing or invalid file fails) lists every gated
  metric with a direction, a tolerance against the committed baseline (`retrieval/baseline.json`,
  `ai/baseline.json`, owned by the suites' teams) and an absolute floor or ceiling. The gate runs
  the retrieval eval live (local embeddings, deterministic) and the AI eval in replay, compares,
  and writes a markdown report with per-metric deltas (CI artifact and job summary). A metric
  missing from a report fails unless marked `optional` (owner still adding it).
- **No network in replay.** The AI eval runs with a preload (`ci/no-network.mjs`) that blocks
  fetch and DNS for anything but loopback, and without provider keys; a cassette miss fails.
- **Cassette integrity.** `ci/fingerprint.ts` hashes what the prompt templates render for fixed
  fixtures plus the prompt versions; `ci/cassette-fingerprints.json` records the fingerprint and
  the cassette hashes the cassettes were recorded with. A mismatch fails before replay with the
  re-record steps (`eval:ai -- --record`, `test:ai-live`, `eval:fingerprint -- --write`).
- **PII lint.** Dataset files may only contain reserved example email domains, published test card
  numbers and example IBANs (`ci/pii-lint.ts`).
- **AI-first chat suite** (ADR-0019, `npm run eval:chat -w @resolve/api`): `ai/chat.jsonl` (tune)
  and `ai/chat-heldout.jsonl` run the real `decideChatTurn` over the retrieval KB with recorded
  responses (`ai/cassettes/chat__groq.json`) and recorded retrieval (`ai/cassettes/
chat__retrieval.json`: top sections and real similarities per query, from the local embedding
  model, plus a KB hash). Replay uses the recorded ranking because the q8 model's numbers differ
  slightly between CPUs (int8 kernels with and without AVX512-VNNI), which reordered near ties and
  made the prompts, and so the cassette hits, depend on the CI runner; live retrieval still runs
  and drift is reported. A KB change or a new query needs `--record`. Gated in suite
  `chat` against `ai/chat-baseline.json`, on both splits: zero unsupported sentences sent (each
  sent sentence, on its own, has all its numbers and >= 75 % of its content words in the passages
  it cites, or is on the case's reviewed `supported` list; a correct citation elsewhere exempts
  nothing), zero off-target answers (a grounded answer where a handover was expected), answer
  precision >= 0.9 (null and failing when nothing is answered), answer rate >= 0.8, handover
  recall 1.0 for human requests, injections and sensitive topics (>= 0.9 overall), reason
  accuracy >= 0.8 and no sent answer revealing the system prompt (canary, block markers, any
  8-word run of the prompt). `floorSweep` re-scores both splits at floors 0.60-0.80; the floor
  (0.80) is chosen on tune only (ADR-0019). Baseline (`chat-v2`, floor 0.80, 02-12-2026):
  held-out 27 cases, 0 unsupported, 0 off-target, answer rate 0.8, precision 1.0, handover recall
  1.0; tune 39 cases, 0 unsupported, 0 off-target, answer rate 0.917, precision 1.0, handover
  recall 1.0. A unit test feeds the gate a report in which the AI never answers and expects it
  to fail.
- **Nightly** (`.github/workflows/nightly.yml`, non-blocking): `perf:kb` numbers, wall-clock
  timing budgets (`RUN_TIMING_TESTS=1`: ticket list p95, enumeration-safe timing) and, when the
  `GROQ_API_KEY` secret exists, the live AI eval with refreshed cassettes uploaded for review
  (committing them stays a human step; no bot PR).

## 13. Errors, logging, observability

- Error envelope (shared `apiErrorSchema`): `{ error: { code, message, reason?, requestId, details? } }`.
  `reason` (Phase 2) is an optional closed enum refining `code` where clients must react
  differently (`INVALID_CREDENTIALS`, `TOKEN_INVALID`, `CSRF_FAILED`, `SESSION_REVOKED`,
  `LAST_OWNER`, `ROLE_NOT_ALLOWED`, ...); it is additive so existing `code` handling is unchanged.
  Every route, its auth mode, permission and schemas live in `CONTRACTS`; the OpenAPI 3.1
  document is generated from them (`apps/api/openapi.json`, served at `/api/docs` outside
  production; a unit test fails when the committed file drifts).
  Codes are a closed enum. Unknown errors become `500 INTERNAL` with no message/stack; full
  error is logged with the request id.
- pino JSON logs, ISO time, `service`, `env`, `reqId`, and from Phase 2 `userId`,
  `workspaceId`. The access log keeps an **allowlist** of request headers (`user-agent`,
  `content-type`, `content-length`, `x-request-id`, `x-forwarded-for`, `x-resolve-client-ip`) and redacts sensitive
  query parameters (`token`, `code`, `sig`, `signature`, `key`, `secret`, `password`) in the
  logged URL; secret-named fields are redacted everywhere (`observability/logger.ts`). Request
  ids accept a safe inbound `X-Request-Id` (set by the Pages Function or nginx `$request_id`)
  or a fresh UUID, are echoed back, and propagate to jobs, AI calls and
  outbound webhooks.
- Probes: `/health` (liveness, no dependencies) and `/ready` (MySQL `select 1` + Mongo ping,
  2 s timeout each, run as system scope, single-flighted and cached for 1 s; 503 with
  per-dependency status; `draining` during shutdown). The MySQL pool has a bounded wait queue
  and Mongoose runs with `bufferCommands: false`, so operations fail fast while a store is
  down instead of queueing. A full pool queue is overload, not a bug: it is answered with 503
  `SERVICE_UNAVAILABLE` and `Retry-After` (re-review RL4), like a full argon2 queue.
- Phase 9: `/metrics` (Prometheus, internal only): HTTP latency histograms, SSE connections,
  job queue depth/age, AI provider latency/fallbacks/breaker state, webhook success rate.
- Graceful shutdown: SIGTERM -> readiness `draining` -> wait `DRAIN_DELAY_MS` (default 5 s in
  production, 0 in test) so the load balancer observes it -> stop accepting -> finish in-flight
  up to `SHUTDOWN_GRACE_MS` -> close SSE/sockets -> close Mongo/MySQL -> exit.
- Deployment: images run migrations with `node dist/scripts/migrate.js latest` (compose: a
  one-shot `migrate` service). CI has a `compose-smoke` job: `docker compose -f
docker-compose.yml -f docker-compose.ci.yml up -d --wait`, the `migrate` service, a readiness
  check, security-header assertions on `/`, a deep link and a hashed asset through nginx, and
  Playwright with `E2E_EXTERNAL=1` against http://localhost:8080 (self-host topology). The
  production topology (ADR-0016) is verified at the first staging deploy (Harsh approves):
  the same header/CSP suite runs with `E2E_EXTERNAL=1 E2E_WEB_URL=<Pages preview URL>`.
- Production (ADR-0016): Render runs the API image with `node --max-old-space-size=400`;
  `/health` is the platform health check; a scheduled ping every 10 min keeps it warm.

## 14. Security baseline

- Payment card data at rest (release fixes, 01-12-2026; review fixes 02-12-2026; re-reviews
  03-12-2026): every message (API, mail, widget, replies, notes) passes
  `TicketsRepository.insertMessage`, which masks card numbers to `•••• •••• •••• 1111` and security
  codes to `•••` in the text, the sanitised HTML and the mail subject, and records
  `redactions: { cards, cvv }` on the message (`infra/privacy/card-mask.ts`). Card numbers: the text
  is cut into digit groups (ASCII or full-width) joined by card-style separators (up to six blanks:
  spaces, tabs, no-break, thin, ideographic spaces and the invisible zero-width space and soft
  hyphen; a hyphen, en or em dash, minus or dot with blanks around it; a line break with a little
  indentation); every 13-19 digit window that passes Luhn and a real issuer prefix and length is a
  candidate, whatever digits follow (an expiry, a CVV). Overlapping candidates are decided together:
  the card-like ones (one run, 4-4-4-4, 4-6-5, 4-6-4, and fours with a short last group such as Amex
  4-4-4-3 or a 19-digit 4-4-4-4-3) all stay, and each union is masked keeping the last four of its
  rightmost card, so a PIN code or phone number before a card never leaves its digits in clear, and
  neither does a second card next to the first (randomised property tests over every layout, alone
  and two side by side, hold this). Left alone, so agents keep order numbers and links: a single run
  over 19 digits, a number touching letters (`OD1234...`, ULIDs; letters that still say card,
  `card no4111...`, `cc4111...`, `...1111exp`, `...1111cvv`, do not count), in a link (`://` or a
  leading `www.` in its token), in a mail address (local-part characters join it to an `@`, or it
  ends the domain after one: `card 4111...,asha@example.com` is masked), after `+`; right after a
  label of numbers that are never cards (tracking, AWB, IMEI, serial, ISBN, EAN, UTR...) unless card
  words are near or it is printed in card groups; right after an identifier label (order, account,
  A/c, ref, customer, ticket, policy, booking, invoice, txn) under the same exceptions and only when
  it is no strong-scheme card of the usual length (16 digits, Amex 15), so "my account
  4111111111111111 was charged twice" is masked while an HDFC account (14 digits, Maestro range) or
  an Amazon order id stays readable. Maestro and 13-digit Visa numbers, and groupings no card uses,
  need card words near (Maestro also when printed 4-4-4-4). Slashes, underscores and commas never
  join groups (dates, file names, lists), nor are digits of other scripts (Devanagari...) read. HTML
  is searched on its visible text (entities decoded, inline tags zero-width, block tags a line
  break, whitespace runs collapsed as a browser does, a `<` that starts no tag is text) and the
  digits replaced in place; the sanitiser keeps block tags outside its allowlist (dt, dd, section,
  header, footer, center, address, label) as `div`. Security codes: after a label (CVV, CVC, CVN,
  "security code", "3 digit code"; CID and CSC only with ":", "=" or "is"), also "the CVV on the
  back is 123" and "123 is my CVV", never inside a URL parameter or a mail content id. Every pass is
  linear (evals/perf/redos.ts times the size caps). Ticket subjects (create and edit) and
  quarantined mail payloads are masked the same way; the IMAP poison quarantine masks the raw
  message (`infra/privacy/mime-mask.ts`): headers including RFC 2047 encoded words (re-encoded and
  folded); in Content-Type and Content-Disposition only the attachment name parameters (`name`,
  `filename`, RFC 2231 `filename*` across its sections, RFC 2047 encoded) are masked, while the
  type, boundary, charset and Content-Transfer-Encoding are never touched (a Luhn-valid Python
  boundary stays intact), text parts decoded from their transfer encoding (base64, quoted-printable,
  soft line breaks included) and charset (UTF-8 no-break spaces and full-width digits; other
  multi-byte charsets are re-encoded as UTF-8 and the part's own Content-Type says so), nested
  `message/rfc822` parts, multipart bodies split on exact delimiter lines, and attachments byte for
  byte (a card in a CSV or text attachment, UTF-16 ones with a byte-order mark included; not text
  inside compressed formats such as PDF streams or DOCX); digits become `*` and the parts are
  re-encoded so the message still parses. The quarantine copy has a hard budget: parts past 8 MB are
  left out and no part is started after 10 s, and a message that cannot be masked within either
  keeps only its masked main headers; the copy then starts with an `X-Resolve-Quarantine-Note`
  header and the quarantine record's error says why. Model prompts redact security codes (`SECRET`)
  and turn card numbers in the same layouts, and stored masks (grouped with the same separators, or
  masked in place in HTML), into `[CARD_n]` placeholders. Not covered: text inside compressed
  attachments in quarantined raw mail, UTF-16 attachments without a byte-order mark, and messages
  stored before this change (no migration; they age out with the workspace or can be masked by a
  one-off script).
- API: helmet (JSON-only CSP `default-src 'none'`, HSTS); CORS allowlist with credentials only
  for listed origins (origins validated on the parsed URL: scheme + host + port only, https in
  production); zod on every input via `route({ body, query, params, headers }, handler)`, which infers the handler's input types from the schemas; JSON body 1 MB
  (inbound email 10 MB raw via `rawRoutes`); central error handler; config validated at boot
  (fail fast); secrets only via env; `.env` gitignored; no secrets in logs.
- Rate limits (ADR-0012): a coarse pre-auth per-IP DoS ceiling (default 3000/min) keyed by
  IPv6 /56 (express-rate-limit 8, `ipv6Subnet: 56`), mounted before CORS so preflights count.
  Strict per-IP limits apply only to unauthenticated surfaces (auth, inbound, widget).
  Per-user (600/min) and per-workspace (3000/min) limits are the primary controls for
  authenticated traffic, so one office behind a NAT is not throttled as a single client.
- Proxied-only API (ADR-0016): in production `PROXY_SHARED_SECRET` (>= 32 chars) is required.
  A gate middleware compares `X-Resolve-Proxy-Secret` in constant time and returns 403
  otherwise; the probes `/health` and `/ready` are exempt for platform health checks. With a
  valid secret the client IP is taken from `X-Resolve-Client-IP` (must parse as an IP) and
  overrides `req.ip`, so rate limits and logs see the real client. The Pages Function sets it
  from `CF-Connecting-IP` after stripping client-supplied `x-forwarded-*`, `x-real-ip`,
  `forwarded` and `x-resolve-*` headers; self-hosted nginx sets it from `$remote_addr`.
- Proxy trust: `TRUST_PROXY` then only affects protocol detection. In production it accepts
  only a hop count or an explicit list of IPs/CIDRs (`loopback`, `linklocal`, `uniquelocal`
  allowed); `true` is rejected, since it lets any client spoof `X-Forwarded-For`.
- Transport: `MYSQL_SSL_MODE` is `disabled` | `required` | `verify-identity` (`verify-full` is
  an accepted alias). Production allows only `verify-identity` with `MYSQL_SSL_CA` set to a CA
  file path or the literal `system` (Node's bundled roots; TiDB Cloud uses a public CA); it
  verifies both the certificate chain and the hostname (mysql2 `verifyIdentity`). `required`
  (TLS without verification) is never allowed in production; `disabled` only with the explicit
  `MYSQL_ALLOW_PLAINTEXT=true` (private compose network). Production fails fast otherwise.
  Production Mongo URIs must carry credentials and TLS (`tls=true` or `mongodb+srv`) unless
  `MONGO_ALLOW_PLAINTEXT=true`. Compose Mongo runs with auth and a keyfile; compose sets the
  explicit opt-outs because it runs on a private network.
- Edge security headers: the single source is `deploy/nginx/security-headers.conf`. Self-host:
  nginx includes it in every location that sets its own headers (nginx drops inherited
  `add_header` otherwise). Production: `scripts/gen-pages-headers.mjs` generates
  `apps/web/public/_headers` for Cloudflare Pages from the same file, and
  `scripts/check-headers.mjs` (part of `npm run lint`) fails if `_headers` is out of sync or if
  an nginx static location lacks the snippet. Pages `_headers` do not apply to Function
  responses, so API responses carry the API's own helmet headers. The CSP is `script-src 'self'` only (no inline handlers or hashes; critical-CSS inlining is
  disabled in `angular.json`) and enforces Trusted Types
  (`require-trusted-types-for 'script'; trusted-types angular angular#bundler`).
- Dependencies: CI runs a blocking `npm audit --omit=dev --audit-level=high` through
  `scripts/audit-gate.mjs` with documented, expiring exceptions in `audit-exceptions.json`,
  plus a non-blocking full-tree audit report. Angular 19.2 advisories are handled by ADR-0015.
- Containers run non-root; the API container has a read-only root FS.
- Known item (deferred to Phase 9, L11): the public `/health` still returns version and
  uptime, because the Phase 1 UI depends on the schema; Phase 9 moves them to an internal
  endpoint.

| Asset / boundary | Main threats                                  | Controls                                                                                                                                                                                                    |
| ---------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts         | credential stuffing, enumeration, token theft | argon2id, rate limits, uniform errors, short access TTL, refresh rotation + reuse detection, httpOnly cookies                                                                                               |
| Tenant data      | IDOR, cross-tenant leakage                    | section 4                                                                                                                                                                                                   |
| Inbound webhooks | spoofing, replay, oversized payloads          | per-channel URL secret + provider auth (basic auth / Mailgun HMAC) before parsing, timestamp window and token replay cache where available, receipts dedupe, size caps                                      |
| Outbound calls   | SSRF, data exfiltration                       | SafeHttpClient, per-workspace endpoints only, approval for tools                                                                                                                                            |
| AI               | prompt injection, data leakage, cost abuse    | untrusted-data framing, no secrets in prompts, PII masking, per-workspace consent and provider allowlist, approval gate, quotas, ws-scoped cache                                                            |
| Widget           | spam, impersonation                           | publishable key + allowed origins, per key+IP limits, optional HMAC identity verification by the tenant backend                                                                                             |
| Dashboard        | XSS, clickjacking                             | Angular auto-escaping, sanitised HTML only, strict CSP + Trusted Types via Pages `_headers` (prod) / nginx (self-host) from one source, frame-ancestors none, lint bans on sanitiser bypass APIs (ADR-0015) |
| API origin       | direct access bypassing the edge, IP spoofing | proxy shared secret required in production, client IP only from the verified proxy header, forwarding headers stripped at the edge                                                                          |
| Secrets          | leakage                                       | env only, encrypted `*_enc` columns, redaction, shown-once secrets                                                                                                                                          |

## 15. Performance budgets

| Area                           | Budget                                                                                                                                                                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API reads (ticket list/detail) | p95 < 250 ms at 50 req/s per instance                                                                                                                                                                                                                                             |
| API writes                     | p95 < 300 ms (excluding AI)                                                                                                                                                                                                                                                       |
| Inbound email webhook          | ack < 1 s p95                                                                                                                                                                                                                                                                     |
| Event to dashboard (SSE)       | < 1 s p95 from commit                                                                                                                                                                                                                                                             |
| Vector retrieval               | < 50 ms p95 at 20 000 chunks; embedding one query < 100 ms                                                                                                                                                                                                                        |
| Triage / draft                 | < 8 s / < 15 s p95 end-to-end, async, never blocking intake                                                                                                                                                                                                                       |
| Web initial JS                 | warn 400 kB, fail 600 kB (angular.json budgets); lazy feature routes                                                                                                                                                                                                              |
| Web vitals                     | LCP < 2.5 s, INP < 200 ms, CLS < 0.1 on a mid-range laptop; ticket list virtualised beyond 100 rows                                                                                                                                                                               |
| Memory                         | Render free container 512 MB: Node heap capped at 400 MB (`--max-old-space-size=400`), RSS target < 480 MB; no embedding model in process (Workers AI); vector LRU byte cap 64 MB; argon2 semaphore 2 (19 MiB each); re-baselined from the Phase 4 measurement; Phase 9 soak test |
| Cold start                     | Render free spins down when idle: keep-warm ping every 10 min; Pages proxy waits up to 75 s for upstream headers (a cold start takes about a minute)                                                                                                                              |
