# Resolve architecture

Status: Phase 0 baseline (28-11-2026). This document is the contract every later phase
follows. Changing a decision here requires a new or superseding ADR in `docs/adr/`.

## 1. System overview

Resolve is a multi-tenant AI support desk. A tenant is a **workspace**. Customers write in
through a support email address (inbound email webhook) or an embeddable chat widget.
Tickets stream live into the Angular dashboard. AI triages each ticket, drafts replies
grounded in the workspace knowledge base (RAG, with citations) and proposes tool actions.
**Nothing leaves the system without human approval.**

```mermaid
flowchart LR
  subgraph Clients
    W[Angular dashboard<br/>apps/web]
    CW[Chat widget<br/>apps/widget]
  end
  subgraph Edge
    NG[nginx<br/>SPA + reverse proxy]
  end
  subgraph API["apps/api (Node 22, Express 5)"]
    HTTP[HTTP routers /api/v1]
    SSE[SSE hub]
    JOBS[Job workers]
    AI[AI layer<br/>provider chain]
    EMB[Embedding worker pool<br/>transformers.js]
  end
  MY[(MySQL 8<br/>tenancy, auth, config, quotas)]
  MO[(MongoDB replica set<br/>tickets, messages, KB, events, jobs)]
  EP[Email provider<br/>inbound + outbound]
  LLM[Groq -> Gemini Flash-Lite -> Workers AI]
  EXT[Tenant HTTP endpoints<br/>getOrderStatus]
  HOOK[Slack / CRM webhooks]

  W -->|HTTPS| NG --> HTTP
  W <-->|SSE| NG
  CW -->|HTTPS| NG
  EP -->|signed webhook| HTTP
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

| Unit               | Responsibility                                                                     | Scaling                  |
| ------------------ | ---------------------------------------------------------------------------------- | ------------------------ |
| `apps/web`         | Agent/admin dashboard SPA, served by nginx which also proxies `/api` (one origin). | Static, CDN-able         |
| `apps/api` HTTP    | REST `/api/v1`, SSE streams, inbound webhooks, probes `/health` `/ready`.          | Stateless; N instances   |
| `apps/api` workers | Same image, `ROLE=worker`: jobs (triage, drafts, embeddings, deliveries, mail).    | Independent of HTTP      |
| `apps/widget`      | Embeddable script + iframe for end customers (Phase 7).                            | Static                   |
| MySQL 8            | System of record for identity, tenancy, configuration, quotas.                     | Primary + replicas later |
| MongoDB            | Ticket/message/KB/AI documents, event log, job queue. Always a replica set.        | Atlas or self-hosted RS  |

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
  infra/mongo/       connection, (Phase 3) model registry + tenancy plugin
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

Rules (enforced by review and ESLint `no-restricted-imports` from Phase 2):

1. A module touches its own repositories only; cross-module calls go through the other
   module's service.
2. Routers never import Mongoose models or Kysely directly; services never read `req`.
3. Request/response bodies are zod schemas in `packages/shared` (`<module>.schemas.ts`);
   the API validates inputs with them and the web app parses responses with them.
4. Only `infra/` knows connection details; only repositories know table/collection names.
5. Import zod as `import * as z from 'zod'` (never `import { z }`): the namespace form lets
   the Angular bundler tree-shake zod locales (measured: lazy chunk 465 kB -> 107 kB raw).

## 3. Data model

IDs: ULIDs (`char(26)`, time-sortable, non-enumerable) for every MySQL primary key and every
cross-store reference (`workspaceId`, `userId`). Mongo documents use `ObjectId` `_id` and
carry `workspaceId` as the ULID string. See ADR-0005. All timestamps are UTC
(`datetime(3)` in MySQL, `Date` in Mongo); the API serialises ISO-8601 and the UI renders
DD-MM-YYYY.

### 3.1 MySQL (Kysely, utf8mb4_0900_ai_ci, InnoDB)

| Table               | Key columns                                                                                                                      | Indexes / constraints                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `workspaces`        | id, name, slug, plan, ai_daily_quota, created_at, deleted_at                                                                     | uq slug                                                |
| `users`             | id, email (lower-cased), password_hash (argon2id), display_name, email_verified_at, disabled_at                                  | uq email                                               |
| `memberships`       | workspace_id, user_id, role enum(owner,admin,agent,viewer), created_at                                                           | pk (workspace_id,user_id); idx user_id                 |
| `invites`           | id, workspace_id, email, role, token_hash, invited_by, expires_at, accepted_at, revoked_at                                       | uq token_hash; idx (workspace_id,email)                |
| `refresh_tokens`    | id, user_id, family_id, token_hash, parent_id, expires_at, revoked_at, revoke_reason, user_agent, ip                             | uq token_hash; idx family_id; idx (user_id,revoked_at) |
| `email_tokens`      | id, user_id, purpose enum(verify_email,reset_password), token_hash, expires_at, used_at                                          | uq token_hash; idx (user_id,purpose)                   |
| `api_keys`          | id, workspace_id, kind enum(widget_public,server), prefix, key_hash, scopes json, allowed_origins json, last_used_at, revoked_at | uq key_hash; idx workspace_id                          |
| `channels`          | id, workspace_id, type enum(email,widget), route_key, from_address, provider, signing_secret_enc, enabled                        | uq route_key; idx (workspace_id,type)                  |
| `sla_policies`      | id, workspace_id, priority enum(low,normal,high,urgent), first_response_mins, resolution_mins                                    | uq (workspace_id,priority)                             |
| `webhook_endpoints` | id, workspace_id, url, secret_enc, events json, enabled, consecutive_failures, disabled_reason                                   | idx workspace_id                                       |
| `tool_configs`      | id, workspace_id, tool enum(get_order_status), endpoint_url, auth_header_enc, timeout_ms, enabled                                | uq (workspace_id,tool)                                 |
| `ai_settings`       | workspace_id (pk), auto_triage, drafts_enabled, tools_enabled, tone, language                                                    | pk workspace_id                                        |
| `usage_counters`    | workspace_id, day date, metric varchar(32), count bigint                                                                         | pk (workspace_id,day,metric)                           |

`*_enc` columns hold AES-256-GCM ciphertext (`v1:<iv>:<tag>:<ct>`, key from
`ENCRYPTION_KEY`, rotation via key id prefix). Token columns store SHA-256 of a 256-bit
random token, never the token. Foreign keys are declared (`ON DELETE CASCADE` from
`workspaces`/`users` to dependants). Every tenant-owned table leads its secondary indexes
with `workspace_id`.

### 3.2 MongoDB (Mongoose, replica set)

Every tenant document has `workspaceId` and **every index starts with `workspaceId`**
(the tenancy plugin also rejects queries without it, section 4.3).

| Collection           | Purpose / notable fields                                                                                                                                                                                                                                       | Indexes                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tickets`            | number (per-workspace seq), subject, status(open,pending,resolved,closed), priority, category, sentiment, channel, customer{email,name,externalId}, assigneeId, tags[], slaDueAt, firstResponseAt, resolvedAt, aiStatus, csat{score,comment,at}, lastMessageAt | {ws,number} uq; {ws,status,lastMessageAt:-1}; {ws,assigneeId,status}; {ws,customer.email}; {ws,tags}; {ws,slaDueAt} partial(status open/pending) |
| `messages`           | ticketId, direction(in,out,internal), authorType(customer,agent,ai,system), authorId, text, htmlSanitized, email{messageId,inReplyTo,references[]}, attachments[{name,size,type,storageKey}]                                                                   | {ws,ticketId,createdAt}; {ws,email.messageId} uq partial                                                                                         |
| `kb_documents`       | title, sourceType(markdown,html,text,url), contentHash, status(processing,ready,failed), version, chunkCount                                                                                                                                                   | {ws,updatedAt:-1}; {ws,contentHash}                                                                                                              |
| `kb_chunks`          | documentId, docVersion, ord, headingPath, text, tokenCount, embedding (BinData float32 x 384), embeddingModel                                                                                                                                                  | {ws,documentId,ord}; text {ws:1,text:"text"}                                                                                                     |
| `ai_drafts`          | ticketId, body, citations[{chunkId,documentId,quote}], provider, model, groundingScore, status(pending,approved,edited,rejected,sent), editRatio, decidedBy, decidedAt                                                                                         | {ws,ticketId,createdAt:-1}; {ws,status,createdAt}                                                                                                |
| `agent_actions`      | ticketId, tool, args, status(proposed,approved,rejected,executing,succeeded,failed), result, decidedBy, idempotencyKey                                                                                                                                         | {ws,ticketId,createdAt}; {ws,idempotencyKey} uq                                                                                                  |
| `events`             | seq (per-workspace), type, payload, actor, createdAt                                                                                                                                                                                                           | {ws,seq} uq; TTL createdAt 24 h                                                                                                                  |
| `counters`           | _id `<ws>:<name>`, seq                                                                                                                                                                                                                                         | _id                                                                                                                                              |
| `jobs`               | type, workspaceId, payload, runAt, status(queued,running,done,failed,dead), attempts, maxAttempts, lockedBy, lockedUntil, lastError, idempotencyKey, requestId                                                                                                 | {status,runAt}; {idempotencyKey} uq partial; TTL done 7 d                                                                                        |
| `webhook_deliveries` | endpointId, eventId, eventType, attempt, status(pending,succeeded,failed,dead), responseStatus, durationMs, nextAttemptAt                                                                                                                                      | {ws,endpointId,createdAt:-1}; {ws,eventId,endpointId} uq                                                                                         |
| `inbound_receipts`   | provider, providerMessageId, receivedAt                                                                                                                                                                                                                        | {ws,provider,providerMessageId} uq; TTL 30 d                                                                                                     |
| `ai_cache`           | key (sha256), response, provider, model                                                                                                                                                                                                                        | {ws,key} uq; TTL 7 d                                                                                                                             |
| `ai_calls`           | purpose, provider, model, latencyMs, tokensIn/Out, outcome, fallbackFrom, requestId                                                                                                                                                                            | {ws,createdAt:-1}; TTL 90 d                                                                                                                      |
| `audit_logs`         | actorType, actorId, action, target, meta, ip, requestId                                                                                                                                                                                                        | {ws,createdAt:-1}; {ws,action,createdAt}; TTL 400 d                                                                                              |

Cross-store rules: MySQL is authoritative for "does this workspace/user/membership exist".
Workspace deletion is a soft delete in MySQL plus a `workspace.purge` job that deletes Mongo
data in batches. Writes that must be atomic with an event (ticket change + `events` insert,
job enqueue) use a Mongo transaction (outbox pattern), which is why Mongo is always a
replica set (ADR-0004).

## 4. Tenancy

### 4.1 Model

A user may belong to many workspaces with one role each. The active workspace is explicit
in every tenant route: `/api/v1/workspaces/:workspaceId/...`. The access token carries
`sub` (user id) only; membership and role are loaded per request (cached for 30 s per
user+workspace, invalidated on role change) so revocation takes effect immediately.

### 4.2 Request pipeline

`authenticate` (verify JWT) -> `resolveTenant` (load membership for `:workspaceId`; a
missing membership returns **404**, not 403, to avoid confirming existence) -> `authorize(permission)`
-> handler receives a `TenantContext { workspaceId, userId, role, requestId }`.

### 4.3 Repository layer: unscoped access impossible by construction

- `WorkspaceId` is a branded type that only `resolveTenant` (and system jobs, from a
  stored job record) can mint.
- Repositories are created per request: `repos.forTenant(ctx)` returns objects whose every
  method adds `workspace_id = ctx.workspaceId` (Kysely) or `{ workspaceId }` (Mongoose).
  There is no exported repository method that accepts a raw filter or omits the scope.
- Mongoose tenancy plugin (defence in depth): pre-hooks on `find*`, `count*`, `update*`,
  `delete*`, `aggregate` (first `$match`) and `save` throw `TenantScopeError` if
  `workspaceId` is absent. Explicitly cross-tenant system tasks (purge, retention) use a
  separate audited `SystemRepository`.
- Models and Kysely table access are importable only from `repository.ts` files (lint rule).
- Inserts take `workspaceId` from the context, never from the request body (bodies are
  zod-parsed with `workspaceId` absent from the schema, so it is stripped).

### 4.4 Threat model (tenancy)

| Threat                                                           | Control                                                                      | Test that must exist                            |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
| IDOR: user of ws A reads ws B ticket by id                       | All lookups are `(workspaceId, id)`; route ws must match membership          | A's token on B's ticket id -> 404               |
| Path ws swap: valid ticket of A requested under `/workspaces/B/` | Membership check on B fails -> 404                                           | yes                                             |
| Body injection of `workspaceId`                                  | Stripped by schema; repo sets it from context                                | create with foreign ws in body lands in own ws  |
| Mongo operator injection (`{"$ne":...}`)                         | `sanitizeFilter`, zod types (strings, not objects)                           | operator payload rejected                       |
| Cross-tenant leakage via SSE                                     | Subscriptions keyed by membership-verified ws; per-event permission filter   | B never receives A's events                     |
| Cross-tenant leakage via RAG / cache                             | Vector search and `ai_cache` keyed by workspace first; cache key includes ws | A's KB never cited for B                        |
| Webhook / tool SSRF into internal network                        | URL allowlist rules + DNS resolution check (section 7.3)                     | private IP targets rejected                     |
| Stale role after demotion                                        | Membership loaded per request (30 s cache, invalidated on change)            | demoted agent loses approve within cache window |
| Enumeration                                                      | ULIDs, 404 for non-members, uniform auth error messages                      |                                                 |

## 5. Authentication

ADR-0006 holds the rationale.

| Item                                                 | Decision                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Password hashing                                     | argon2id (`argon2` package), m=19 MiB, t=2, p=1; rehash on login when params change. Min length 10, max 128, checked against a small common-password list.                                                                                                                                              |
| Access token                                         | JWT HS256 (`ACCESS_TOKEN_SECRET`, >= 32 bytes, `kid` header for rotation), TTL 15 min, claims `sub, iat, exp, jti, iss, aud`. Sent as `Authorization: Bearer`. Web keeps it in memory only.                                                                                                             |
| Refresh token                                        | 256-bit opaque random, stored as SHA-256 in `refresh_tokens` with `family_id`. Cookie `rs_rt`: httpOnly, Secure, SameSite=Strict, Path=`/api/v1/auth`, Max-Age 30 d (sliding, absolute family cap 90 d).                                                                                                |
| Rotation                                             | Every `/auth/refresh` revokes the presented token (`replaced`) and issues a child in the same family, in one MySQL transaction (`SELECT ... FOR UPDATE`).                                                                                                                                               |
| Reuse detection                                      | Presenting a revoked token revokes the **whole family** (`reuse_detected`), writes an audit log, returns 401. A 10 s grace window returns the already-issued child for benign concurrent refreshes (multiple tabs) only if the same UA+IP.                                                              |
| CSRF (cookie routes `/auth/refresh`, `/auth/logout`) | SameSite=Strict + mandatory `Origin` check against the allowlist + double-submit token: non-httpOnly cookie `rs_csrf` (random, set with the refresh cookie) must equal header `X-CSRF-Token`. All other routes use bearer tokens, which browsers never attach automatically, so they are not CSRF-able. |
| Login                                                | Uniform error `INVALID_CREDENTIALS` for unknown email / wrong password; dummy hash verify for unknown emails (timing). Rate limit 10 / 15 min per IP+email, 100 / 15 min per IP.                                                                                                                        |
| Email verification                                   | 256-bit token, SHA-256 stored, 24 h, single use. Unverified users can sign in but cannot invite members or connect channels.                                                                                                                                                                            |
| Password reset                                       | `POST /auth/password/forgot` always 202 (no account enumeration); token 30 min single use; success revokes all refresh families of the user.                                                                                                                                                            |
| Mailer                                               | `Mailer` interface; `ConsoleMailer` (logs the message with tokens redacted except in `development`) and `SmtpMailer` (nodemailer). Config validation **rejects** `MAIL_TRANSPORT=console` when `NODE_ENV=production`; send failures surface as errors and job retries, never silent success.            |
| Logout                                               | Revokes the family, clears both cookies. "Sign out everywhere" revokes all families.                                                                                                                                                                                                                    |

## 6. Authorization (RBAC)

Roles: **Owner, Admin, Agent, Viewer** (per workspace). End customers (email/widget) are
not users and have no dashboard access; they act only on their own conversation through a
widget session token or an email thread token. The source of truth is
`packages/shared/src/auth/rbac.ts` (`ROLE_PERMISSIONS`, `hasPermission`, `canAssignRole`),
used by API guards and by the web app to hide actions; the API is the only enforcement point.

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

Invariants: a workspace always has at least one owner (last owner cannot leave or be
demoted); an admin cannot grant admin or owner; role changes and removals are audited.

## 7. Integrations

### 7.1 Inbound email

- Each email channel gets a route key; the address is `<route_key>@<INBOUND_DOMAIN>`.
  Provider adapters (Postmark/Mailgun/SendGrid shape) live behind `InboundEmailAdapter`
  (`verify(rawBody, headers)`, `parse(rawBody) -> InboundEmail`).
- `POST /api/v1/inbound/email/:provider`: raw body parser (`express.raw`, 10 MB) mounted
  **before** JSON parsing for this route only; signature verified on the raw bytes with the
  channel signing secret using `crypto.timingSafeEqual`; timestamp tolerance 5 min.
- Idempotency: insert into `inbound_receipts` (unique ws+provider+messageId) first; a
  duplicate returns 200 without side effects.
- Threading: `In-Reply-To`/`References` matched against `messages.email.messageId`, then a
  reply token in the Reply-To plus-address; otherwise a new ticket.
- HTML is sanitised (allowlist) before storage; text part preferred for AI. Attachments are
  size-capped (10 MB total) and stored by key (object storage adapter; local disk in dev).
- Handler persists ticket+message+event in one Mongo transaction, enqueues `ticket.triage`,
  responds 200 within 1 s. Failures before persistence return 5xx so the provider retries.

### 7.2 Outbound webhooks (Slack/CRM)

- Events: `ticket.created`, `ticket.updated`, `ticket.resolved`, `message.created`,
  `draft.approved`, `csat.received`. Payload: `{ id, type, createdAt, workspaceId, data }`.
- Headers: `X-Resolve-Event-Id` (idempotency key for receivers), `X-Resolve-Delivery-Attempt`,
  `X-Resolve-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>`.
  Per-endpoint secret (32 bytes, shown once, rotatable with a 24 h overlap of two secrets).
- Delivery via the job queue: timeout 10 s, no redirects, response body read capped at 64 KB.
- Retry: 2xx = success. 408/429/5xx/network errors retry with exponential backoff and full
  jitter: `delay = random(0, min(6 h, 30 s * 2^attempt))`, honour `Retry-After`, max 10
  attempts (~24 h). Other 4xx: no retry. 410: disable endpoint.
- Dead letter: final failures get `status=dead`, visible in the UI with manual replay.
  20 consecutive dead deliveries auto-disable the endpoint and notify admins.

### 7.3 Outbound HTTP safety (webhooks and agent tools)

One `SafeHttpClient`: https only in production; resolve DNS and reject loopback, private
(RFC 1918), link-local (incl. 169.254.169.254), CGNAT, multicast, IPv6 ULA/link-local and
IPv4-mapped forms; connect to the resolved IP (prevents DNS rebinding); no redirects;
timeouts; max response size; no forwarding of internal headers.

### 7.4 Realtime (SSE)

ADR-0008 holds the rationale.

- `GET /api/v1/workspaces/:wid/events` (`text/event-stream`). Auth via the bearer header:
  the web client uses a fetch-based EventSource implementation (ReadableStream), so tokens
  never appear in URLs and token refresh on 401 is possible.
- Event format: `id: <per-workspace seq>`, `event: <type>`, `data: <json>`; heartbeat
  comment every 25 s; `retry: 3000`.
- Producers insert into `events` inside the same transaction as the change (outbox). Each
  API instance runs one change stream on `events` (inserts only) and dispatches to local
  subscribers of that workspace, applying a per-event permission filter.
- Reconnect: the client sends `Last-Event-ID`; the server replays `seq > last` from
  `events` (24 h / 1000 events window). If the gap exceeds retention it sends `event: reset`
  and the client refetches lists.
- Limits: 5 concurrent streams per user, 2000 per instance (503 beyond); streams are closed
  when the access token expires (client reconnects with a fresh token), on membership
  revocation, and on shutdown drain.
- nginx: `proxy_buffering off`, 1 h read timeout (see `apps/web/nginx.conf`).

## 8. Background jobs

Mongo-backed queue (ADR-0009): `jobs` collection, workers claim with `findOneAndUpdate`
(`status=queued, runAt<=now` -> `running, lockedUntil=now+lease`), heartbeat extends the
lease, expired leases are reclaimed, retries use the same backoff+jitter helper as webhooks,
`maxAttempts` then `dead`. Handlers must be idempotent (idempotency keys on side effects).
Job types: `ticket.triage`, `draft.generate`, `kb.ingest`, `kb.embed`, `action.execute`,
`webhook.deliver`, `mail.send`, `workspace.purge`, `analytics.rollup`. `requestId` and
`workspaceId` propagate into job logs.

## 9. AI layer

ADR-0010 holds the rationale.

```
AiService (purpose-level API: triage, draft, planTools)
  -> QuotaGuard (usage_counters, per-workspace daily limit)
  -> ResponseCache (ai_cache, ws-scoped, sha256 of purpose+prompt+schema+kbVersion)
  -> ProviderChain [Groq (gpt-oss), Gemini Flash-Lite, Cloudflare Workers AI]
       each wrapped in CircuitBreaker + timeout + structured-output validation
```

- `LlmProvider { id; complete(req: { system, messages, jsonSchema?, maxTokens, temperature }, signal): Promise<LlmResult> }`.
  Model ids and API keys come from env (`GROQ_MODEL`, `GEMINI_MODEL`, `CF_AI_MODEL`, ...);
  a provider without a key is skipped. Free-tier limits are not hardcoded: 429/quota
  responses open the breaker for that provider using `Retry-After`.
- Per call timeout 15 s, total budget 30 s. Fallback to the next provider on timeout, 429,
  5xx, network error, or output that fails zod validation after one repair attempt.
- Circuit breaker per provider: open after 5 consecutive failures or > 50 % failures over the
  last 20 calls; half-open probe after 30 s (or `Retry-After`).
- Quota: `ai_daily_quota` per workspace (UTC day), incremented atomically
  (`INSERT ... ON DUPLICATE KEY UPDATE count = count + 1`) before calling; cache hits are free.
- Degradation: if all providers fail or quota is exhausted, the ticket gets
  `aiStatus=unavailable|quota_exceeded`, the UI shows "AI unavailable, handle manually", and
  a retry job is scheduled. Ticket intake never depends on AI.
- Every call is logged to `ai_calls` (no prompt bodies at info level; prompts are stored only
  in `ai_drafts` for audit).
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

## 10. RAG pipeline

ADR-0011 holds the rationale.

1. Ingest: markdown, HTML (sanitised to text with headings), plain text, URL import (via
   SafeHttpClient). Max 2 MB per document. `contentHash` dedupes.
2. Chunk: split on headings, then ~350 tokens with 15 % overlap; keep `headingPath`.
3. Embed: transformers.js `Xenova/bge-small-en-v1.5` (384 dims, quantised ONNX, revision
   pinned) in a `worker_threads` pool (never on the event loop). Vectors L2-normalised and
   stored as float32 BinData. Model files are baked into the API image (no runtime download).
4. Retrieve (hybrid): (a) cosine similarity = dot product over the workspace's vectors,
   brute force, from an in-process per-workspace cache keyed by KB version; (b) Mongo text
   search `{ workspaceId, $text }`; merge with reciprocal rank fusion; top 8; drop below a
   tuned similarity floor.
5. Generate: numbered sources in the prompt; output `{ reply, citations: [sourceNumber], confidence }`.
6. Ground-check: every citation must reference a retrieved chunk; uncited factual drafts or
   no sources above the floor produce a "needs human answer" draft rather than a guess.

Budget: up to 20 000 chunks per workspace (~30 MB vectors) keeps brute-force search under
~20 ms. Above that, the `VectorIndex` interface switches to Atlas Vector Search
(`$vectorSearch` with a `workspaceId` filter) when deployed on Atlas.

## 11. Analytics

Computed from Mongo by a nightly + on-demand `analytics.rollup` job into per-workspace daily
aggregates: first response time, resolution time (median/p90), tickets by channel/category,
AI-handled share (tickets resolved with an approved AI draft and no human-written reply),
draft outcomes (accepted as-is vs edited vs rejected, mean edit ratio), CSAT (1-5 from email
link or widget, one per ticket), SLA breach rate.

## 12. Evals

ADR-0014 holds the rationale. `evals/` holds a labelled, synthetic (no customer PII) dataset:
`tickets.jsonl` (text, expected category/priority/sentiment) and `rag.jsonl` (question,
expected supporting chunk ids, KB fixture). Metrics: triage accuracy and macro-F1 per field;
retrieval recall@8 and MRR; grounding = citation precision (cited chunks within expected) and
unsupported-claim rate. CI on every PR: retrieval metrics (deterministic, local embeddings)
plus triage/grounding replayed from recorded provider responses (cassettes); thresholds fail
the build. Nightly/manual workflow runs live providers with repository secrets and refreshes
cassettes by PR.

## 13. Errors, logging, observability

- Error envelope (shared `apiErrorSchema`): `{ error: { code, message, requestId, details? } }`.
  Codes are a closed enum. Unknown errors become `500 INTERNAL` with no message/stack; full
  error is logged with the request id.
- pino JSON logs, ISO time, `service`, `env`, `reqId`, and from Phase 2 `userId`,
  `workspaceId`. Redaction of auth headers, cookies, signature headers and secret-named
  fields (`observability/logger.ts`). Request ids accept a safe inbound `X-Request-Id`
  (nginx `$request_id`) or a fresh UUID, are echoed back, and propagate to jobs, AI calls and
  outbound webhooks.
- Probes: `/health` (liveness, no dependencies) and `/ready` (MySQL `select 1` + Mongo ping,
  2 s timeout each, 503 with per-dependency status; `draining` during shutdown).
- Phase 9: `/metrics` (Prometheus, internal only): HTTP latency histograms, SSE connections,
  job queue depth/age, AI provider latency/fallbacks/breaker state, webhook success rate.
- Graceful shutdown: SIGTERM -> readiness `draining` -> stop accepting -> finish in-flight up
  to `SHUTDOWN_GRACE_MS` -> close SSE/sockets -> close Mongo/MySQL -> exit.

## 14. Security baseline

helmet (JSON-only CSP `default-src 'none'`, HSTS), CORS allowlist with credentials only for
listed origins, rate limits (per IP global 300/min; per user 600/min; per workspace
3000/min; auth and inbound routes stricter; ADR-0012), zod on every input (body, query,
params, headers where used), JSON body 1 MB (inbound email 10 MB raw), central error handler,
config validated at boot (fail fast, production requires https CORS and DB password), secrets
only via env, `.env` gitignored, no secrets in logs, dependency audit in CI (Phase 9),
containers non-root with read-only root FS.

| Asset / boundary | Main threats                                  | Controls                                                                                                        |
| ---------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Accounts         | credential stuffing, enumeration, token theft | argon2id, rate limits, uniform errors, short access TTL, refresh rotation + reuse detection, httpOnly cookies   |
| Tenant data      | IDOR, cross-tenant leakage                    | section 4                                                                                                       |
| Inbound webhooks | spoofing, replay, oversized payloads          | HMAC on raw body, timestamp window, receipts dedupe, size caps                                                  |
| Outbound calls   | SSRF, data exfiltration                       | SafeHttpClient, per-workspace endpoints only, approval for tools                                                |
| AI               | prompt injection, data leakage, cost abuse    | untrusted-data framing, no secrets in prompts, approval gate, quotas, ws-scoped cache                           |
| Widget           | spam, impersonation                           | publishable key + allowed origins, per key+IP limits, optional HMAC identity verification by the tenant backend |
| Dashboard        | XSS, clickjacking                             | Angular auto-escaping, sanitised HTML only, strict CSP via nginx, frame-ancestors none                          |
| Secrets          | leakage                                       | env only, encrypted `*_enc` columns, redaction, shown-once secrets                                              |

## 15. Performance budgets

| Area                           | Budget                                                                                              |
| ------------------------------ | --------------------------------------------------------------------------------------------------- |
| API reads (ticket list/detail) | p95 < 250 ms at 50 req/s per instance                                                               |
| API writes                     | p95 < 300 ms (excluding AI)                                                                         |
| Inbound email webhook          | ack < 1 s p95                                                                                       |
| Event to dashboard (SSE)       | < 1 s p95 from commit                                                                               |
| Vector retrieval               | < 50 ms p95 at 20 000 chunks; embedding one query < 100 ms                                          |
| Triage / draft                 | < 8 s / < 15 s p95 end-to-end, async, never blocking intake                                         |
| Web initial JS                 | warn 400 kB, fail 600 kB (angular.json budgets); lazy feature routes                                |
| Web vitals                     | LCP < 2.5 s, INP < 200 ms, CLS < 0.1 on a mid-range laptop; ticket list virtualised beyond 100 rows |
| Memory                         | API < 512 MB RSS including embedding model                                                          |
