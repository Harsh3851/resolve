# Deployment runbook

Production topology (ADR-0016): browser → **Cloudflare Pages** (Angular app, `widget.js`, and a
Pages Function that proxies `/api/*` and `/health`) → **Render** free web service (API, SSE, job
runner; `ROLE=all`, 400 MB heap) → **MongoDB Atlas M0** + **TiDB Cloud Starter**; Cloudflare
Workers AI (embeddings), Groq (LLM), Gmail (support inbox: IMAP in, Gmail API out, ADR-0020).

One-time account setup: [DEPLOY-SETUP.md](DEPLOY-SETUP.md). Every deploy needs Harsh's approval.

**Production (live since 03-12-2026):** web <https://resolveit.pages.dev> (Pages project
`resolveit`; `resolve.pages.dev` was taken), API <https://resolve-api-sltv.onrender.com> (Render
service `resolve-api`, deployed from the public repository URL, so no Render GitHub app), Google
Cloud project `resolveitharsh` (Gmail API, OAuth app In production, gmail.send only).

## 0. Before the first deploy

1. Accounts and values ready (DEPLOY-SETUP.md checklist).
2. CI green on the commit to deploy: lint, typecheck, unit + integration tests, eval gate,
   compose smoke.
3. Local production rehearsal passes (section 7).
4. TiDB check passes against the real cluster (section 6).

## 1. Order of a deploy

1. **Migrations** (section 3) against TiDB, from a laptop. They are additive (new tables and
   columns, never destructive in the same release), so the running version keeps working.
2. **API**: Render → `resolve-api` → **Manual Deploy** → _Deploy latest commit_ (auto-deploy is
   off). Wait for the health check to pass (Render waits for `/health`; the app listens only
   after Mongo, MySQL and every index are ready).
3. **Web**: automatic production deploys are off (DEPLOY-SETUP.md step 3b.6): once CI is green
   on the commit, Pages → **Deployments → Create deployment** (branch `main`). Pages builds are
   atomic; the old version serves until the new one is live.
4. **Smoke** (section 4). On failure: rollback (section 5).

## 2. Environment

All variables are listed in `.env.example` (documented) and `render.yaml`; the test
`apps/api/test/unit/env-completeness.test.ts` fails when one is missing anywhere. Production
validation refuses to boot (exit 1, readable message in the Render log) on:

- missing secrets (access/CSRF, `PROXY_SHARED_SECRET` < 32 chars, `ENCRYPTION_KEYS`);
- http origins (`CORS_ORIGINS`, `APP_BASE_URL`);
- Mongo without credentials or TLS;
- MySQL without `MYSQL_SSL_MODE=verify-identity` and a CA, or as a root user (`root` or
  `<prefix>.root`: the API runs as `<prefix>.resolve_app`, RS-M4; there is no override, root
  stays in the TiDB SQL editor);
- the dev mail transport; `MAIL_TRANSPORT=gmail_api` without `GMAIL_CLIENT_ID`,
  `GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN`; `smtp` without credentials (`smtp` is still
  accepted for self-hosting, but Render free blocks ports 25/465/587, so the API logs a warning
  when it runs there with `smtp`);
- IMAP without verified TLS;
- the in-process embedding model or its fallback;
- Gemini enabled without a paid tier;
- test-only switches (`AUTH_RATE_LIMIT_SCALE`, `MAIL_NEW_ACCOUNT_SCALE`, `AI_REPLAY_CASSETTES`).

An empty value (or only spaces) counts as unset everywhere: optional variables left blank in the
Render form take their default, while a required one fails with "(the variable is set but
empty)".

**Live demo (`DEMO_*`).** `POST /api/v1/demo/sessions` hands out temporary accounts and
workspaces without sign-up, so it is **off** (`DEMO_ENABLED=false`, also the default) until the
release security sweep says GO; when off it answers 404 and existing demo accounts stay contained.
When on, the defaults are sized for the free plan: 20 concurrent demos (`DEMO_MAX_CONCURRENT`),
200 a day (`DEMO_DAILY_CREATIONS`), 60 minutes each (`DEMO_TTL_MINUTES`); per client prefix
(IPv6 /64, IPv4 /32) 2 new demos an hour and 6 a day, per network (/48, /24) 6 an hour; at most 2
live demos per prefix and 4 per network (1 and 2 once half the slots are taken); 200 changes of
at most 16 KB per demo, inside the demo storage tier (`STORAGE_QUOTA_DEMO_MB`, 2 MB), so 20 demos
stay under about 45 MB (under 9 % of Atlas M0); 8 live AI calls per demo and 90 a day for all
demos (`DEMO_AI_CALLS_PER_*`), within a daily demo token pool of 10 % of
`AI_DAILY_TOKEN_BUDGET_GROQ` (`DEMO_AI_TOKEN_SHARE`), never from a tenant's share. Demos never
send mail or call external URLs; everything but the audit trail (attachment files and storage
ledgers included) is deleted at expiry (job + 5-minute sweeper). Turning it on: set
`DEMO_ENABLED=true` on Render, then the web flag `DEMO_ENABLED_BY_DEFAULT`; check with
`node scripts/smoke-prod.mjs --base ... --demo on` (expects 201 from `POST /api/v1/demo/sessions`
with the app's Origin), and `--demo off` (expects 404) after switching it off (section 4).

_Demo token pool (decision, release re-check D-1)._ Every live AI call made from a demo workspace
reserves its estimated tokens from one shared counter for all demos, `demo:ai:tokens:<provider>`,
capped at `DEMO_AI_TOKEN_SHARE` (default 0.1) of the provider's daily token budget, and is settled
to the tokens the provider reports. Demo calls never touch the `ai:tokens:*` counters that tenants'
triage, drafts and AI chat are checked against, and recorded demo answers (served when the demo
budget is spent, or always while tenant AI is off) cost no tokens at all. When the pool is empty a
demo gets recorded answers until 00:00 UTC, while tenants keep their whole budget. The pool comes
on top of the tenants' budget, so the provider's real daily use can reach
`AI_DAILY_TOKEN_BUDGET_GROQ × (1 + DEMO_AI_TOKEN_SHARE)`: the defaults, 180 000 + 18 000, stay
under Groq's free tier of about 200 000; lower the share (0 serves only recorded answers) if the
budget is raised.

_Refused-action audit (decision, release re-check D-2)._ A demo visitor who calls a refused
operation gets 403 every time, but the `demo.action_blocked` audit row is written only the first
time per demo session and operation. The demo session record keeps the list of operations already
audited (one atomic update, so parallel retries still write one row) and is deleted with the demo.
The audit log is shared by every tenant and kept for 400 days, so a retry loop must not be able to
grow it; one row per session and operation still shows what a visitor tried.

Pages variables: `NODE_VERSION=22`, `API_ORIGIN` (https Render URL), `PROXY_SHARED_SECRET`
(encrypted, same value as on Render; **Production only**, never Preview), optional
`UPSTREAM_TIMEOUT_MS` (75 000: a cold start takes about a minute), `MAX_BODY_BYTES`.

## 3. Migrations (TiDB)

Render free has no shell or pre-deploy hook, so migrations run from a laptop with the production
database settings. Create `.env.production` (git-ignored) with at least the production values of
`NODE_ENV=production`, `MYSQL_*`, and the other variables production validation requires (copy
them from Render; they are only used to load the config), plus the DDL user
`MIGRATION_MYSQL_USER` / `MIGRATION_MYSQL_PASSWORD` (`<prefix>.resolve_migrate`, DEPLOY-SETUP.md
section 2). The API's own `MYSQL_USER` (`<prefix>.resolve_app`) has no DDL rights, so migrations
cannot run as it (release security RS-M4). Then:

```
npm run build:shared
ENV_FILE=$PWD/.env.production npm run db:migrate -- status
ENV_FILE=$PWD/.env.production npm run db:migrate -- latest
```

The log line `connecting for migrations` says `"user":"migration"` when the DDL user is used.

**Interrupted run** (laptop asleep, connection lost, Ctrl-C): just run `latest` again. MySQL and
TiDB commit each DDL statement on its own, so a step can be applied without being recorded in
`kysely_migration`; every step runs one statement and first checks `information_schema`, skipping
a table, column or index that already exists (`apps/api/src/infra/mysql/migrations/ddl.ts`), and
the re-run records it. The migration lock is a session lock (`GET_LOCK`) and is released when the
killed connection closes, so nothing needs unlocking. A new migration must be written with those
helpers; the integration suite re-runs every registered step on a migrated schema and fails if
one is not re-runnable. If a step still fails on re-run, compare the object it names with its
migration: a name check does not repair an object created by hand with a different definition.
On TiDB, first run `ADMIN SHOW DDL JOBS;`: TiDB runs DDL as background jobs that keep going after
the client is gone, so wait until no recent job is `queueing`, `running` or `rollingback` before
re-running; otherwise the re-run does not see the change yet, starts it a second time and fails.

Mongo collections and indexes need no step: the API creates them at startup (`api.init()`)
before it listens.

## 4. Smoke

```
node scripts/smoke-prod.mjs --base https://resolveit.pages.dev --api https://resolve-api-sltv.onrender.com
# with a test account: add --email ... --password ...   (cookies + SSE through the proxy)
# with a widget key:   add --widget-key rs_pk_... --widget-origin https://allowed.example
# live demo switch:    add --demo off  (expects 404)  or  --demo on  (expects 201)
```

The smoke script checks:

- `/health` through the proxy (cold start allowed: 90 s);
- request-id echo;
- CSP, frame, nosniff, referrer and COOP headers on the shell;
- SPA deep links;
- deep links (`/auth/login`, `/settings/account`) carry no relative target in a `Link` header:
  Cloudflare Pages copies index.html's `modulepreload` links into that header (Early Hints), and
  browsers resolve it against the requested path, ignoring `<base href>`, so the production build
  emits root-absolute URLs (`"deployUrl": "/"` in `apps/web/angular.json`; `build-pages.mjs`
  refuses a build with relative ones);
- `widget.js` hosting and cache;
- API JSON and headers;
- spoofed forwarding headers stripped;
- sign-up Origin and validation guards;
- direct API: `/ready` is ready, and unproxied or forged-secret calls get 403;
- login cookies (Secure, HttpOnly, SameSite=Strict, host-only);
- SSE first frame through the proxy (not buffered);
- widget origin rules;
- the operator API through the proxy: 404 without a token; with `OPERATOR_TOKEN=<token>` in the
  environment (never as an argument), 200 with it and 404 with a wrong one (RS-M2);
- with `--demo off|on`, the live demo switch: `POST /api/v1/demo/sessions` with the app's Origin
  answers 404 while `DEMO_ENABLED=false`, and 201 with a demo session while it is on (a 429 or 503
  fails the check and names the error code: the demo is on but rate limited or full; retry later).

It is read-only unless `--signup` or `--demo on` (one demo, deleted at its expiry like any other).

Then a short manual pass in a browser: sign up (verification mail arrives), create a channel,
send a mail to `resolve.support.demo+<key>@gmail.com` (ticket appears live within ~60 s),
reply (mail arrives), embed the widget on a test page.

## 5. Rollback

- **API**: Render → `resolve-api` → **Events** → pick the previous successful deploy →
  **Rollback**. Migrations are additive, so the previous version runs on the new schema.
- **Web**: Pages → **Deployments** → previous production deployment → **⋯ → Rollback to this
  deployment**.
- **Bad config**: fix the variable on Render (saving restarts the service).
- **Outbound mail misbehaving**: pause it without a deploy (section 8).

## 6. TiDB check

Verified 01-12-2026 against a local **TiDB v8.5.1** (`tidb-server --store=unistore`, the same
SQL layer as TiDB Cloud Starter): every MySQL migration and the full API integration suite
(PROGRESS.md has the numbers). To repeat it against the real cluster before the first deploy (an
empty, throwaway database; the tests truncate tables):

```
# in the TiDB SQL editor: CREATE DATABASE resolve_test_check;
MYSQL_HOST=<TIDB_HOST> MYSQL_PORT=4000 MYSQL_USER='<TIDB_USER>' MYSQL_PASSWORD='<TIDB_PASSWORD>' \
MYSQL_TEST_DATABASE=resolve_test_check MYSQL_TEST_SSL=verify-identity \
  npm run test:integration -w @resolve/api -- test/integration/mysql.test.ts test/integration/auth.test.ts test/integration/workspaces.test.ts
# then: DROP DATABASE resolve_test_check;
```

Then check the grants of the API user (RS-M4) in the SQL editor:
`SHOW GRANTS FOR '<prefix>.resolve_app';` must list only `SELECT, INSERT, UPDATE, DELETE` per
table and `SELECT, INSERT` on `audit_logs`, with no `ALL PRIVILEGES`, `CREATE`, `ALTER` or `DROP`.

Local reproduction without an account (user space, no sudo):

```
curl -sSfL -o tidb.tar.gz https://tiup-mirrors.pingcap.com/tidb-v8.5.1-linux-amd64.tar.gz && tar -xzf tidb.tar.gz
./tidb-server --store=unistore --path=$PWD/data -P 4001 --status=10081 --host=127.0.0.1 &
# create user/database as root, then run the suite with MYSQL_PORT=4001 (see PROGRESS.md)
```

## 7. Rehearse locally (production build, 400 MB heap, real proxy code)

```
npm run build                                # shared, api, web, widget
node scripts/build-pages.mjs                 # Pages output with widget.js and _headers
# API in production mode (TLS/plain-text switches as the compose stack uses them):
NODE_ENV=production ... node --max-old-space-size=400 apps/api/dist/main.js
API_URL=http://127.0.0.1:3000 PROXY_SHARED_SECRET=... npx tsx scripts/pages-local.mjs   # :8788
node scripts/smoke-prod.mjs --base http://127.0.0.1:8788 --api http://127.0.0.1:3000
```

`scripts/pages-local.mjs` serves the Pages output with its `_headers` and SPA fallback and runs the
**real** Pages Function proxy for `/api/*` and `/health`.

## 8. Operations

- **Logs**: Render → `resolve-api` → **Logs**. One JSON line per event (pino):
  - fields `level`, `time`, `service`, `env`, `msg`, `req.id`;
  - credentials redacted (authorization, cookies, proxy secret, operator token, signatures).
    Search by request id: the proxy sends `X-Request-Id` (generated, or the client's when it is
    well formed), the API logs and echoes it, and error envelopes carry it as `requestId`.
- **Alerts**: what each alert mail means and what to do first is in "Incidents and alerts"
  below; monitors in "Monitoring".
- **Outbound-mail kill switch** (ADR-0018):

  ```
  curl -X POST https://resolveit.pages.dev/api/v1/ops/mail-pauses -H "X-Resolve-Operator-Token: <token>" \
    -H 'content-type: application/json' -d '{"scope":"global","reason":"incident"}'
  ```

  `scope` can also be `workspace` or `account`, with `targetId`. `DELETE .../mail-pauses/<id>`
  lifts it. Replies wait; nothing is dropped. Without a valid token every `/api/v1/ops` request
  is 404 (checked before anything else); the audit log records the operator's label. The Pages
  proxy forwards `X-Resolve-Operator-Token` only on `/api/v1/ops/*` and strips it everywhere
  else (RS-M2). If the proxy itself is down, the same call works directly against the Render URL
  with the proxy headers: `-H "X-Resolve-Proxy-Secret: <PROXY_SHARED_SECRET>"
-H "X-Resolve-Client-IP: <your IP>"`.

- **Operator alerts** (runbook, ADR-0018). Mailed to `ALERT_EMAIL` with the subject below.
  - _AI provider groq rejected the API key; AI is unavailable on it for every workspace_: a 401
    or 403 from the provider (key revoked, expired, mistyped). Logged and mailed once per 15
    minutes per provider; the chain no longer retries the provider's other model with the same
    key. Rotate the key in the Render environment (`GROQ_API_KEY`, `GEMINI_API_KEY` or
    `CLOUDFLARE_API_TOKEN`) and redeploy; tickets meanwhile show "AI unavailable".
  - _AI provider groq: 80 % of the daily token budget used_ / _daily token budget used up_:
    Groq is counted in tokens as well as requests (`AI_DAILY_TOKEN_BUDGET_GROQ`, 180 000, below
    the free tier's ~200 000 tokens/day). Tokens have the same fair share as requests: one
    workspace gets at most `AI_WORKSPACE_BUDGET_SHARE` of the day (25 %: 45 000 tokens, about 12
    drafts of ~3 500 tokens), its widget traffic at most half of that share (22 500 tokens, about
    13 AI chat answers of ~1 700 tokens with their verification, about 10 with long threads;
    widget tokens count toward the share, so a tenant never exceeds it), and busy workspaces
    together at most 80 %, so a reserve stays for quiet ones. Each call takes its estimate up
    front and is settled to the reported usage (no usage reported: the estimate; a timeout, 5xx
    or 429: the prompt). When a call would not fit, Groq is skipped like an open circuit and AI
    work degrades to "AI unavailable" until 00:00 UTC (retry jobs pick it up); only the platform
    total alerts. Check `ai_calls` for the workspaces using the most tokens; lower
    `AI_WORKSPACE_BUDGET_SHARE` if one tenant dominates. Counters: `ai:tokens:groq` (platform
    total, read by other features for headroom), `ai:tokens:groq:<workspace>` (all its calls),
    `ai:tokens:groq:<workspace>:widget` (widget calls, also counted in the former),
    `ai:tokens:groq:busy`.
  - _Outbound mail: daily send budget exhausted_: a shared pool is empty, so customer replies
    wait until the next UTC day.
    1. Render logs: search `workspace reply volume high` and `mail refused` to find which
       workspaces or accounts sent the most today.
    2. If one tenant is abusing: pause it (`scope: workspace` or `account`, `targetId`); its
       queued replies wait instead of failing.
    3. If it is a broad spike (marketing blast, bug): a short `global` pause, then lift it.
    4. Account mail (verification, password reset) keeps flowing unless the pause sets
       `"includeAccountMail": true`; only do that for a confirmed compromise.
  - _Outbound mail: one workspace is using more than half of the reply budget_: check the
    workspace (Render logs, audit log); pause it if it is not legitimate. It repeats at most
    hourly while the condition lasts.
  - Lift with `DELETE`; deferred replies retry within 15 minutes.
  - Issuing operator tokens: `node scripts/gen-secrets.mjs --operator=<name>` prints a token and
    its `label:sha256`. Append the pair to `OPERATOR_TOKENS` on Render
    (`harsh:<hash>,alice:<hash>`) and keep the token in your password manager. To revoke or
    rotate, remove or replace the pair (saving restarts the service).

- **AI chat models** (ADR-0019). Widget AI chat sends an answer only if it was written by
  `groq:openai/gpt-oss-120b` and judged by `groq:openai/gpt-oss-20b` (`CHAT_VETTED_MODELS`, the
  models the chat eval measures). Changing `GROQ_DRAFT_MODEL` or `GROQ_MODEL` to anything else
  makes every widget AI chat hand over to the team; the API logs `AI chat: no vetted model
configured` at boot when that happens. To move models: add them to `CHAT_VETTED_MODELS`, record
  the chat eval cassettes for them (`npm run eval:chat -w @resolve/api -- --record`), re-tune the
  floor (ADR-0019) and ship that change first.

- **Tenant AI switch** (RS-M6). `AI_TENANT_ENABLE_ALLOWED` is `true` in render.yaml since
  03-12-2026, when the owner signed off `docs/legal` (privacy, terms, subprocessors); before that it
  stayed `false`. While it is false no workspace can turn
  AI on, no provider is called for any tenant, and the live demo serves recorded responses. Turning
  it on (after the sign-off) restarts the service; workspaces that had enabled AI resume without
  new consent. To stop all tenant AI at once (a provider incident, a terms change), set it back to
  `false`.
- **Storage** (release security RS-H2). Atlas M0 holds 512 MB for every tenant, and a full M0
  refuses writes cluster-wide. Two layers:
  - Per-workspace quotas by tier, counted on every insert (tickets, messages, customers, AI
    drafts/triage/call logs, agent actions, webhook deliveries, widget visitors, KB documents,
    versions and chunks, quarantined mail payloads): demo 2 MB, unverified owner 2 MB, verified
    owner 25 MB (`STORAGE_QUOTA_*_MB`). Over it: 413 `STORAGE_QUOTA_EXCEEDED`. A daily
    reconciliation recounts the real bytes, so deletes and expiries are given back within a day.
  - Per owner account, an aggregate cap across every non-demo workspace it is charged for
    (`STORAGE_QUOTA_OWNER_MB`, 50 MB; the account charged is the workspace's verified owner with
    the lowest user id, as for outbound mail). An account owns at most 3 workspaces
    (`MAX_OWNED_WORKSPACES`), so one verified account holds at most 50 MB (about 10 % of M0)
    instead of 250 MB. Over it: 413 `STORAGE_OWNER_QUOTA_EXCEEDED`. The aggregate
    (`storage_owner_usage`) is charged with the workspace ledger and recounted by the same daily
    reconciliation; after an ownership change the old account keeps the bytes until that recount.
    A soft-deleted workspace keeps its data for the 30-day grace period, so it stays charged to
    the account recorded on its ledger and counts towards `MAX_OWNED_WORKSPACES` until the purge,
    which gives its bytes back (deleting and recreating does not lift either limit). Account
    deletion and a demo purge remove the account's aggregate and its daily KB embedding slice
    counters (`kb_platform_usage`, `embed:<day>:owner:<id>`); the recount drops the aggregate of
    an account that owns nothing.
  - Rollout of the owner cap and the 3-workspace limit: nothing is deleted or migrated. The first
    daily recount after the deploy writes each account's aggregate from its workspaces' real
    bytes; an account already above 50 MB keeps all its content and reads, but every new charged
    write in any of its workspaces gets 413 `STORAGE_OWNER_QUOTA_EXCEEDED` until it deletes
    content (or an operator raises `STORAGE_QUOTA_OWNER_MB`). An account that already owns more
    than 3 workspaces keeps them; it just cannot create another. (No production accounts existed
    at release, so no one is affected today.)
  - `GET /api/v1/workspaces/:id/storage` (owners and admins) shows a workspace its usage, the
    owner aggregate (to that owner only, with the number of workspaces holding content charged
    to the account) and the coarse platform state (`normal`, `restricted`, `read_only`); no
    platform byte counts are exposed. `availableBytes` includes the owner's remaining aggregate
    only for that owner; for an admin or co-owner it is the workspace's own remainder, so the
    owner's usage elsewhere cannot be worked out from it.
  - The platform guard reads `dbStats` every 5 minutes. From 80 % of `STORAGE_PLATFORM_LIMIT_MB`
    (_Platform storage admission control_ alert): only verified workspaces may store content;
    sign-ups, new workspaces and demos are refused (503 `STORAGE_PLATFORM_FULL`). From 95 %
    (_Platform storage READ-ONLY_): every counted write is refused with `Retry-After`; logins,
    sessions, jobs and the outbox keep working.
  - On the alert: Atlas → Collections → sort by size; Render logs `storage quota reached` show
    which workspaces write the most. Purge abandoned demo or deleted workspaces (they are purged
    automatically after 30 days), lower `STORAGE_QUOTA_*` if one tier is the cause, or move to a
    paid cluster. The guard clears itself on the next check once usage falls (_back to normal_).
  - Embeddings have three daily caps (chunks), all below the Workers AI free allocation of 10 000
    neurons/day (about 15 500 chunks): per workspace `KB_EMBED_DAILY_CHUNKS` (3 000), per owner
    account across its workspaces `KB_EMBED_OWNER_DAILY_CHUNKS` (4 000) and platform-wide
    `KB_EMBED_PLATFORM_DAILY_CHUNKS` (12 000). The remaining headroom is for interactive query
    embeddings (searches and drafts), which are short and not counted. A document over a cap
    fails with a clear "re-index tomorrow" error; refused batches give their units back.
- **Pages Functions quota** (RS-M5). Each request through the proxy is one Function invocation
  against the free daily quota (100 000, reset 00:00 UTC); static files are not (`_routes.json`
  limits the Function to `/api/*` and `/health`). The API counts proxied requests per UTC day and
  mails _Pages Functions quota at N % today_ at 70 % and 90 % of `PAGES_FUNCTIONS_DAILY_LIMIT`.
  On the alert: check Cloudflare → Workers & Pages → the project → Metrics for the source; a
  single client cannot be rate-limited on `*.pages.dev` (no zone). Options, in order: a custom
  domain with one Cloudflare rate-limiting rule on `/api/*` (the free plan allows one), Workers
  Paid (10 million requests a month), or pausing the widget for the noisiest workspace. Past the
  quota every API call fails until the reset; the static site keeps working.
- **Data retention and deletion** (RS-M3). A daily sweep in the API, plus TTL indexes:

  | Data                                         | Kept                                      | How                                    |
  | -------------------------------------------- | ----------------------------------------- | -------------------------------------- |
  | Deleted workspace (all Mongo and MySQL data) | 30 days after deletion, then purged       | daily sweep (`infra/retention`)        |
  | Account (`DELETE /api/v1/auth/me`)           | deleted at once; solo workspaces as above | API (sole owners must transfer first)  |
  | Refresh tokens (IP, user agent)              | 30 days after expiry or revocation        | daily sweep                            |
  | Email verification and reset tokens          | 7 days after use or expiry                | daily sweep                            |
  | Dead jobs / finished jobs                    | 30 days / 1 day                           | daily sweep / TTL                      |
  | AI call logs / AI cache                      | 90 days / 7 days                          | TTL                                    |
  | AI chat turn log (`ai_chat_turns`)           | 90 days                                   | TTL                                    |
  | Quarantined inbound mail                     | 7 days                                    | TTL                                    |
  | Webhook delivery log / inbound receipts      | 30 days                                   | TTL                                    |
  | Outbox events                                | 24 hours                                  | TTL                                    |
  | Demo workspaces                              | their lifetime (60 minutes by default)    | demo sweeper                           |
  | Audit log                                    | 400 days (up to ~430: monthly, by hand)   | monthly, as the migration user (below) |

  The audit log is append-only for the API user, so its retention runs from a laptop with the
  migration user once a month: `ENV_FILE=$PWD/.env.production npm run db:migrate -- retention`
  (`AUDIT_RETENTION_DAYS`, default 400), so an entry can live up to about 430 days. Entries are
  never changed on account or workspace deletion, so they keep what they recorded: the actor's
  user id, IP address and user agent on every entry, and the invitee email in `meta` for
  `invite.created` / `invite.revoked`. The privacy notice states this. Tickets themselves follow
  the workspace (there is no per-ticket delete yet).

- **Secret rotation**:
  - Access-token secret: put the old value in `ACCESS_TOKEN_PREVIOUS_SECRET`, set a new
    `ACCESS_TOKEN_SECRET`, and remove the previous one after 15 minutes.
  - Encryption keys: prepend `k2:...` to `ENCRYPTION_KEYS` and keep `k1` while old rows exist.
  - Proxy secret: change it on Render and Pages together (expect a minute of 403s).
  - Operator tokens: generate a new one per operator and replace its `label:sha256` pair.

### Monitoring

| Monitor                                | Checks                                                        | Alerts                       |
| -------------------------------------- | ------------------------------------------------------------- | ---------------------------- |
| Keep-warm ping (cron-job.org, 10 min)  | `PAGES_URL/health`: the proxy and the process are up          | cron-job.org mail on failure |
| Readiness (UptimeRobot keyword, 5 min) | `RENDER_URL/ready` contains `"status":"ready"` (Mongo, MySQL) | UptimeRobot mail             |
| Render notifications                   | failed deploy, unhealthy or crashed service                   | Render mail                  |
| `ALERT_EMAIL`                          | the API's own alerts below                                    | mail from the support inbox  |

`/ready` is only reachable on the Render URL (the Pages proxy forwards `/api/*` and `/health`
only; `/health` and `/ready` are exempt from the proxy secret). Setup: DEPLOY-SETUP.md section 4.
The API's alert mails go out through the same Gmail API transport, so a broken Gmail token
cannot report itself: the readiness monitor and Render notifications cover that case, and the
log says `gmail api send failed` with `failure: auth`.

### Incidents and alerts

Every alert mail links here. Fatal alerts are sent at most once per 10 minutes, operator alerts
once per alert key per hour; all go to `ALERT_EMAIL`.

| Subject (`[resolve-api] ...`)                                              | Meaning                                                                                                   | First steps                                                                                                                                                                                                           |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startupFailed`                                                            | The process could not start: config error, Mongo or MySQL unreachable within 60 s, index creation failed. | Render log: the `startup failed` line names it (`mongo did not connect within 60000 ms`, `Invalid configuration: ...`). Fix the variable or check the Atlas/TiDB status page; Render restarts the instance by itself. |
| `uncaughtException`, `unhandledRejection`                                  | A bug crashed the process; Render restarts it.                                                            | Render log around the `fatal` line (stack in the mail). If it repeats after a deploy, roll back (section 5).                                                                                                          |
| `http server error`                                                        | The HTTP listener failed (for example the port is taken).                                                 | Render log; redeploy. Persisting: roll back.                                                                                                                                                                          |
| `Outbound mail: daily send budget exhausted`                               | A shared mail budget is empty; replies wait until 00:00 UTC.                                              | "Operator alerts" above: find the sender in the log, pause the workspace or account if abusive.                                                                                                                       |
| `Outbound mail: one workspace is using more than half of the reply budget` | One tenant dominates outbound mail.                                                                       | Check it (log, audit log); pause it if it is not legitimate.                                                                                                                                                          |
| `Platform storage admission control` / `Platform storage READ-ONLY`        | Atlas M0 is 80 % / 95 % full.                                                                             | "Storage" above: purge, lower quotas, or move to a paid cluster. Clears itself (`Platform storage back to normal`).                                                                                                   |
| `Pages Functions quota at N % today`                                       | The proxy is at 70 % / 90 % of its free daily requests.                                                   | "Pages Functions quota" above.                                                                                                                                                                                        |

Without an alert mail (readiness monitor, Render notification or a user report):

1. Check `/health` and `/ready` on the Render URL (a cold start takes about a minute).
2. Render log: `fatal` and `error` lines; Atlas and TiDB status pages.
3. Mail problems: `gmail api send failed` (`failure: auth` means the refresh token or scope is
   wrong: "Mail transport credentials refused" below; `quota` means Gmail's own daily limit).
   Pause outbound mail if it misbehaves (kill switch above).
4. Roll back if a deploy caused it (section 5).
5. Note the timeline in PROGRESS.md.

#### Mail transport credentials refused

Symptom: Render log lines `reply deferred: the mail transport refused its credentials` and
`gmail api send failed` with `failure: auth` (level error), repeating about every 15 minutes
per waiting reply; in the app, replies stay "Sending…" with `mail transport credentials
refused; retrying at ...`. Causes: the refresh token was revoked or expired (a password change,
"Remove access" in the Google account, a consent screen left in "Testing"), the token lacks
`gmail.send`, or the Gmail API is not enabled for the account (400 `failedPrecondition`).

1. Fix the credentials: DEPLOY-SETUP.md 5b step 5 (new refresh token), then update
   `GMAIL_REFRESH_TOKEN` (and the client id/secret if those changed) on Render; the service
   restarts.
2. Nothing else is needed for waiting replies: they spend no delivery attempt while deferred
   and go out at their next 15-minute check (verify a `mail sent` line follows).
3. Replies that reached the dead letter anyway (before this deferral existed, or after
   `MAIL_SEND_MAX_ATTEMPTS` network/5xx failures) show "Not delivered" on the ticket. Find them with
   a read-only query in the Atlas Data Explorer, collection `messages`:
   `{ "delivery.status": "failed" }` (project `workspaceId`, `ticketId`, `delivery.lastError`).
   Requeue each through the app, never by editing documents: a member of that workspace clicks
   **Retry sending** on the message, or calls
   `POST /api/v1/workspaces/<workspaceId>/tickets/<ticketId>/messages/<messageId>/retry` with
   their session. The retry reuses the reply's Message-ID, so threading is kept.
4. Survey mail (`csat.request` jobs, 5 attempts) is not deferred: a survey lost in the window is
   not resent; the ticket simply has no rating.

### Support address and inbound mail

- Customers write to `resolve.support.demo+<channel key>@gmail.com` (the address shown on each
  email channel). The key routes the mail to that workspace's channel; replies carry a
  `+<key>.<ticket token>` Reply-To, so answers (also to the CSAT survey) land on their ticket.
- The bare address `resolve.support.demo@gmail.com` is shared by every workspace, so mail sent to
  it (or to an unknown key) cannot be routed safely. It creates **no ticket** and gets **no
  auto-reply** (an auto-reply to a forged sender is backscatter). The API logs it at warn:
  `inbound mail not routed (no ticket created)` with `reason` (`no_plus_address` or
  `unknown_address_key`), the sender's domain only and running totals (`unroutedTotals`).
  Search the Render log for it now and then; if real customers write to the bare address, tell
  the workspace owner to publish their channel address. The mail itself stays in the Gmail inbox.
- The poller reads **INBOX only**. Mail Gmail files as **Spam** is never seen: keep the "Never
  send it to Spam" filter (DEPLOY-SETUP.md 5a step 4) and look at the Spam folder weekly.
- Mail is polled every 60 s; a ticket appears within about a minute.

### Backups and restore drill

Atlas M0 has no backups and TiDB Starter's are not downloadable, so backups are taken from your
laptop with `scripts/backup.mjs` and kept off both providers. No GitHub workflow stores dumps.

**Tools** (once): MySQL 8 client tools (`mysqldump`, `mysql`; Ubuntu `sudo apt install
mysql-client`, macOS `brew install mysql-client`) and MongoDB Database Tools 100.x
(`mongodump`, `mongorestore`; <https://www.mongodb.com/try/download/database-tools>, macOS
`brew install mongodb-database-tools`). `npm ci` at the repository root (the scripts use the
`mysql2` and `mongodb` packages). TiDB's own Dumpling also works for TiDB, but mysqldump with
the flags the script sets (`--single-transaction --skip-lock-tables --no-tablespaces
--column-statistics=0 --set-gtid-purged=OFF`) is enough at this size and restores into MySQL or
TiDB alike.

**Run** (weekly):

```
BACKUP_PASSPHRASE="$(pass show resolve/backup)" \
  node --env-file=.env.production scripts/backup.mjs --dir="$HOME/resolve-backups" --keep=8
```

- It reads `MONGO_URI`, `MYSQL_*` and the DDL user `MIGRATION_MYSQL_*` (it reads every table,
  migration bookkeeping included) from `.env.production`, and `BACKUP_PASSPHRASE` (at least 20
  characters) from your password manager, never from a file in the repository.
- Output: `resolve-<UTC time>/` with `tidb.sql.gz.enc`, `mongo.archive.enc`, `counts.json.enc`
  (row and document counts before and after each dump) and `manifest.json` (sizes, SHA-256,
  tool versions; no secrets). Each file is AES-256-GCM encrypted with a scrypt key from the
  passphrase (format in `scripts/lib/backup-crypto.mjs`); the script verifies every file
  before it reports success, deletes a failed attempt, and keeps the newest `--keep` backups.
- **Schedule**: `crontab -e` on your laptop, Sundays 10:00 IST, with the passphrase from a
  root-only file or keyring (cron has no password manager):
  `0 10 * * 0 cd ~/personal/resolve && BACKUP_PASSPHRASE="$(cat ~/.config/resolve/backup.pass)" node --env-file=.env.production scripts/backup.mjs >> ~/resolve-backups/backup.log 2>&1`
  (`chmod 600` on both files).
- **Off-provider copy**: copy the newest directory to a second place you control (an external
  disk, or a personal cloud drive: it is encrypted). Not to Atlas, TiDB, Render or GitHub.
- **Escrow**: the backup is useless without `BACKUP_PASSPHRASE`, and the restored data's
  encrypted columns (`*_enc`: channel secrets, AI keys) are useless without the
  `ENCRYPTION_KEYS` that were live when it was taken. Keep both in your password manager, with
  an offline copy (printed or on the external disk, separately from the backups). After
  rotating `ENCRYPTION_KEYS`, keep the old key until no backup that needs it is retained.

**Restore drill** (monthly, and after any change to the scripts or schema): restore into empty
scratch databases and check the counts. Locally, against a throwaway MySQL database and mongod:

```
mysql -e 'CREATE DATABASE resolve_drill'
RESTORE_MYSQL_HOST=127.0.0.1 RESTORE_MYSQL_USER=... RESTORE_MYSQL_PASSWORD=... \
RESTORE_MYSQL_DATABASE=resolve_drill RESTORE_MONGO_URI=mongodb://127.0.0.1:27017/resolve_drill \
BACKUP_PASSPHRASE=... node scripts/restore.mjs ~/resolve-backups/resolve-<time>
```

It checks the manifest hashes, authenticates every file before streaming it, refuses a target
that is not empty or is the backup's own source, and prints each table and collection as
`ok`/`FAIL` (the restored count must lie between the counts taken before and after the dump).
Drop the scratch databases afterwards. **Disaster recovery** is the same command against a new,
empty TiDB database (`RESTORE_MYSQL_SSL_MODE=verify-identity`, `RESTORE_MYSQL_SSL_CA=system`, the
migrate user) and a new Atlas database; then point `MYSQL_DATABASE`/`MONGO_URI` on Render at them,
re-run `db:grants` for the app user, and deploy.

## 9. Known limits (free tier) and Phase 9 follow-ups

- **Cold start** about a minute after 15 idle minutes (keep-warm ping; the proxy waits 75 s
  for headers).
- **Render free**: 750 instance hours a month per workspace (keep `resolve-api` the only free
  service there), outbound SMTP ports blocked (mail goes through the Gmail API, ADR-0020),
  limited monthly bandwidth on the Hobby workspace (JSON is compressed, the idle job runner
  polls every 8 s instead of every 500 ms, and API responses are `Cache-Control: no-store`).
  After a split into `ROLE=http` + `ROLE=worker`, the worker is not woken by the HTTP process's
  enqueues, so it polls idle every 2 s at most: new replies and triage start within about 2 s,
  at four times the idle query rate of `ROLE=all`.
  `sync: false` variables added to `render.yaml` later must be added by hand in the dashboard.
- **Shared limits**: about 500 Gmail mails a day for the whole mailbox (400 budgeted), Groq/Gemini free quotas,
  Workers AI free neurons, Pages Functions 100 000 requests a day (alerted at 70 % and 90 %,
  see "Pages Functions quota" in section 8).
- **Alerts still to wire** (Phase 9 items):
  - an email or webhook on `mail refused: daily send budget exhausted`, on `workspace reply
volume high` and on AI provider budget exhaustion or breaker open;
  - `inbound quarantine over its record cap`;
  - `webhook endpoint disabled`.
  - Today they are error/warn log lines only; Render log search or a log drain is needed.
- **Backups** are manual from a laptop (section 8, "Backups and restore drill"): the data since
  the last weekly backup is at risk if Atlas or TiDB loses it.
- **Atlas and TiDB open to 0.0.0.0/0** (no static outbound IPs on Render free). Mitigated by TLS
  and generated passwords; revisit with a paid plan.
