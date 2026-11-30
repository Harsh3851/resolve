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

Pages variables: `NODE_VERSION=22`, `API_ORIGIN` (https Render URL), `PROXY_SHARED_SECRET`
(encrypted, same value as on Render), optional `UPSTREAM_TIMEOUT_MS` (45 000), `MAX_BODY_BYTES`.

## 3. Migrations (TiDB)

Render free has no shell or pre-deploy hook, so migrations run from a laptop with the production
database settings. Create `.env.production` (git-ignored) with at least the production values of
`NODE_ENV=production`, `MYSQL_*`, and the other variables production validation requires (copy
them from Render; they are only used to load the config), then:

```
npm run build:shared
ENV_FILE=$PWD/.env.production npm run db:migrate -- status
ENV_FILE=$PWD/.env.production npm run db:migrate -- latest
```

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
- widget origin rules.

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
  is 404 (checked before anything else); the audit log records the operator's label.

- **Operator alerts** (runbook, ADR-0018). Mailed to `ALERT_EMAIL` with the subject below.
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
  Workers AI free neurons, Pages Functions 100 000 requests a day.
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
