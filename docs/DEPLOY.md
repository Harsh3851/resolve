# Deployment runbook

Production topology (ADR-0016): browser → **Cloudflare Pages** (Angular app, `widget.js`, and a
Pages Function that proxies `/api/*` and `/health`) → **Render** free web service (API, SSE, job
runner; `ROLE=all`, 400 MB heap) → **MongoDB Atlas M0** + **TiDB Cloud Starter**; Cloudflare
Workers AI (embeddings), Groq (LLM), Gmail IMAP/SMTP (support inbox).

One-time account setup: [DEPLOY-SETUP.md](DEPLOY-SETUP.md). Every deploy needs Harsh's approval.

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
3. **Web**: Cloudflare Pages deploys on push to `main` (or **Retry deployment** /
   **Create deployment**). Pages builds are atomic; the old version serves until the new one is
   live.
4. **Smoke** (section 4). On failure: rollback (section 5).

## 2. Environment

All variables are listed in `.env.example` (documented) and `render.yaml`; the test
`apps/api/test/unit/env-completeness.test.ts` fails when one is missing anywhere. Production
validation refuses to boot (exit 1, readable message in the Render log) on:

- missing secrets (access/CSRF, `PROXY_SHARED_SECRET` < 32 chars, `ENCRYPTION_KEYS`);
- http origins (`CORS_ORIGINS`, `APP_BASE_URL`);
- Mongo without credentials or TLS;
- MySQL without `MYSQL_SSL_MODE=verify-identity` and a CA;
- the dev mail transport, or SMTP without credentials;
- IMAP without verified TLS;
- the in-process embedding model or its fallback;
- Gemini enabled without a paid tier;
- test-only switches (`AUTH_RATE_LIMIT_SCALE`, `MAIL_NEW_ACCOUNT_SCALE`, `AI_REPLAY_CASSETTES`).

**Live demo (`DEMO_*`).** `POST /api/v1/demo/sessions` hands out temporary accounts and
workspaces without sign-up, so it is **off** (`DEMO_ENABLED=false`, also the default) until the
release security sweep says GO; when off it answers 404 and existing demo accounts stay contained.
When on, the defaults are sized for the free plan: 20 concurrent demos (`DEMO_MAX_CONCURRENT`),
200 a day (`DEMO_DAILY_CREATIONS`), 60 minutes each (`DEMO_TTL_MINUTES`); per client prefix
(IPv6 /64, IPv4 /32) 2 new demos an hour and 6 a day, per network (/48, /24) 6 an hour; at most 2
live demos per prefix and 4 per network (1 and 2 once half the slots are taken); 200 changes of
at most 16 KB per demo, inside the demo storage tier (`STORAGE_QUOTA_DEMO_MB`, 2 MB), so 20 demos
stay under about 45 MB (under 9 % of Atlas M0); 8 live AI calls per demo and 90 a day for all
demos (`DEMO_AI_CALLS_PER_*`), never from a tenant's share. Demos never send mail or call external URLs; everything but the audit
trail is deleted at expiry (job + 5-minute sweeper). Turning it on: set `DEMO_ENABLED=true` on
Render, then the web flag `DEMO_ENABLED_BY_DEFAULT`; check `POST /api/v1/demo/sessions` (with
the app's Origin) answers 201, and 404 again after switching it off.

Pages variables: `NODE_VERSION=22`, `API_ORIGIN` (https Render URL), `PROXY_SHARED_SECRET`
(encrypted, same value as on Render), optional `UPSTREAM_TIMEOUT_MS` (45 000), `MAX_BODY_BYTES`.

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

Mongo collections and indexes need no step: the API creates them at startup (`api.init()`)
before it listens.

## 4. Smoke

```
node scripts/smoke-prod.mjs --base https://resolve.pages.dev --api https://resolve-api.onrender.com
# with a test account: add --email ... --password ...   (cookies + SSE through the proxy)
# with a widget key:   add --widget-key rs_pk_... --widget-origin https://allowed.example
```

The smoke script checks:

- `/health` through the proxy (cold start allowed: 60 s);
- request-id echo;
- CSP, frame, nosniff, referrer and COOP headers on the shell;
- SPA deep links;
- `widget.js` hosting and cache;
- API JSON and headers;
- spoofed forwarding headers stripped;
- sign-up Origin and validation guards;
- direct API: `/ready` is ready, and unproxied or forged-secret calls get 403;
- login cookies (Secure, HttpOnly, SameSite=Strict, host-only);
- SSE first frame through the proxy (not buffered);
- widget origin rules;
- the operator API through the proxy: 404 without a token; with `OPERATOR_TOKEN=<token>` in the
  environment (never as an argument), 200 with it and 404 with a wrong one (RS-M2).

It is read-only unless `--signup`.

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
- **Alerts**:
  - `ALERT_EMAIL` gets one mail per 10 minutes on startup failure, uncaught exception or
    unhandled rejection, and the operator alerts below (one per alert key per hour).
  - Render notifications cover failed deploys and an unhealthy service.
  - cron-job.org mails when the keep-warm ping fails (site down).
- **Outbound-mail kill switch** (ADR-0018):

  ```
  curl -X POST https://resolve.pages.dev/api/v1/ops/mail-pauses -H "X-Resolve-Operator-Token: <token>" \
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
    the free tier's ~200 000 tokens/day). When a call would not fit, Groq is skipped like an open
    circuit and AI work degrades to "AI unavailable" until 00:00 UTC (retry jobs pick it up).
    Check `ai_calls` for the workspaces using the most tokens; lower `AI_WORKSPACE_BUDGET_SHARE`
    if one tenant dominates.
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

- **Tenant AI switch** (RS-M6). `AI_TENANT_ENABLE_ALLOWED` stays `false` (render.yaml) until
  `docs/legal/subprocessors.md` has passed legal review. While it is false no workspace can turn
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
    Account deletion and a demo purge remove the account's aggregate and its daily KB embedding
    slice counters (`kb_platform_usage`, `embed:<day>:owner:<id>`); the recount drops the
    aggregate of an account that owns nothing.
  - `GET /api/v1/workspaces/:id/storage` (owners and admins) shows a workspace its usage, the
    owner aggregate (to that owner only) and the coarse platform state (`normal`, `restricted`,
    `read_only`); no platform byte counts are exposed.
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
  | Quarantined inbound mail                     | 7 days                                    | TTL                                    |
  | Webhook delivery log / inbound receipts      | 30 days                                   | TTL                                    |
  | Outbox events                                | 24 hours                                  | TTL                                    |
  | Demo workspaces                              | their lifetime (60 minutes by default)    | demo sweeper                           |
  | Audit log                                    | 400 days                                  | monthly, as the migration user (below) |

  The audit log is append-only for the API user, so its retention runs from a laptop with the
  migration user once a month: `ENV_FILE=$PWD/.env.production npm run db:migrate -- retention`
  (`AUDIT_RETENTION_DAYS`, default 400). The audit trail keeps user ids, never emails, after an
  account is deleted. Tickets themselves follow the workspace (there is no per-ticket delete yet).

- **Secret rotation**:
  - Access-token secret: put the old value in `ACCESS_TOKEN_PREVIOUS_SECRET`, set a new
    `ACCESS_TOKEN_SECRET`, and remove the previous one after 15 minutes.
  - Encryption keys: prepend `k2:...` to `ENCRYPTION_KEYS` and keep `k1` while old rows exist.
  - Proxy secret: change it on Render and Pages together (expect a minute of 403s).
  - Operator tokens: generate a new one per operator and replace its `label:sha256` pair.
- **Incidents**:
  1. Check `/health` and `/ready` on the Render URL.
  2. Read the Render log for `fatal` lines; Atlas and TiDB status pages.
  3. Pause mail if it is involved.
  4. Rollback if a deploy caused it.
  5. Note the timeline in PROGRESS.md.

## 9. Known limits (free tier) and Phase 9 follow-ups

- **Cold start** about 30-45 s after 15 idle minutes (keep-warm ping; the proxy waits 45 s for
  headers).
- **Shared limits**: about 500 Gmail mails a day (400 budgeted), Groq/Gemini free quotas,
  Workers AI free neurons, Pages Functions 100 000 requests a day (alerted at 70 % and 90 %,
  see "Pages Functions quota" in section 8).
- **Alerts still to wire** (Phase 9 items):
  - an email or webhook on `mail refused: daily send budget exhausted`, on `workspace reply
volume high` and on AI provider budget exhaustion or breaker open;
  - `inbound quarantine over its record cap`;
  - `webhook endpoint disabled`.
  - Today they are error/warn log lines only; Render log search or a log drain is needed.
- **Backups**: Atlas M0 has no automated backups. Weekly `mongodump` + TiDB export runbook still
  to write.
- **Atlas and TiDB open to 0.0.0.0/0** (no static outbound IPs on Render free). Mitigated by TLS
  and generated passwords; revisit with a paid plan.
