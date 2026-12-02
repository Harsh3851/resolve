# ADR-0016: Deployment topology (free tier, single origin)

Status: Accepted (28-11-2026, Phase 0 re-review N1). Hosting decision by Harsh Shukla
(docs/SCHEDULE.md): free, no card, everything must work.

**Context.** Production hosting is Cloudflare Pages (web), Render free web service (API,
512 MB), MongoDB Atlas M0 and TiDB Cloud Starter (MySQL-compatible, TLS mandatory). There is no
nginx in front of production. Without changes: the security headers and CSP/Trusted Types that
ADR-0015 relies on would never be sent; `*.pages.dev` and `*.onrender.com` are different sites
(both public suffixes), so the SameSite=Strict refresh and CSRF cookies of ADR-0006 would be
cross-site and third-party; the API would be reachable directly, with spoofable client IPs; and
an in-process ONNX embedding model does not fit in 512 MB.

**Decision.**

1. **One origin.** The browser only talks to the Pages host. A Pages Function
   (`apps/web/functions/api/[[path]].ts`, plus `apps/web/functions/health.ts`) reverse-proxies
   `/api/*` and `/health` to the Render API. Shared logic lives in
   `apps/web/functions/_lib/proxy.ts`:
   - The response body is streamed through unbuffered, so SSE works. Cloudflare's ~100 s idle
     timeout is covered by the 25 s SSE heartbeats.
   - Client-supplied `x-forwarded-*`, `x-real-ip`, `forwarded` and `x-resolve-*` headers are
     stripped, as are hop-by-hop headers.
   - The proxy sets `X-Resolve-Client-IP` from `CF-Connecting-IP`, `X-Resolve-Proxy-Secret`
     (Pages env `PROXY_SHARED_SECRET`), `X-Forwarded-Proto: https`, `X-Forwarded-Host` and a
     safe `X-Request-Id`.
   - Body limit `MAX_BODY_BYTES` (default 12 MiB): Content-Length is checked up front and
     chunked bodies are counted as they stream; over the limit the proxy returns a 413
     envelope.
   - Time-to-headers timeout `UPSTREAM_TIMEOUT_MS` (default 75 s; a Render free cold start takes
     about a minute, 01-12-2026). Once headers arrive, the streamed body is never cut.
   - The upstream request asks for gzip (the API compresses JSON, never SSE), which is the leg
     billed against Render's bandwidth; fetch() decodes it, so the proxy drops the upstream
     Content-Encoding/Content-Length and the edge re-encodes for the browser.
   - Redirects are never followed. Upstream failure returns 502 with a `SERVICE_UNAVAILABLE`
     envelope; a timeout returns 504.
   - `API_ORIGIN` must be https.

   Both cookies (`__Secure-rs_rt` Path=/api/v1/auth, `__Host-rs_csrf` Path=/) are therefore
   first-party, and ADR-0006 works unchanged.

2. **Security headers from one source.** `deploy/nginx/security-headers.conf` stays the
   single source. `scripts/gen-pages-headers.mjs` generates `apps/web/public/_headers` from
   it. `scripts/check-headers.mjs` (in `npm run lint`) fails if `_headers` is out of sync or
   if an nginx static location lacks the snippet. Pages `_headers` do not apply to Function
   responses; API responses carry the API's own helmet headers.
3. **Proxied-only API.** With `NODE_ENV=production`, `PROXY_SHARED_SECRET` (at least 32 chars)
   is required. A gate middleware compares `X-Resolve-Proxy-Secret` in constant time and
   answers 403 otherwise. `/health` and `/ready` are exempt for platform health checks. With a
   valid secret, the client IP comes from `X-Resolve-Client-IP` (it must parse as an IP) and
   overrides `req.ip`, so rate limits (ADR-0012) and logs use the real client. `TRUST_PROXY`
   then only affects protocol detection.
4. **Lean API on Render free.** The API Docker image runs with
   `node --max-old-space-size=400`: a heap budget of about 400 MB and an RSS target under
   480 MB in the 512 MB container. There is no in-process ML. Embeddings use Cloudflare Workers
   AI (`@cf/baai/bge-small-en-v1.5`, 384 dims) behind `EmbeddingProvider`; transformers.js is
   dev/test only, and production config rejects it (Phase 4). The vector LRU is capped at
   64 MB and argon2 runs behind a semaphore of 2. A scheduled ping every 10 min keeps the
   service warm; cold start is tested in Phase 9. `ROLE=all` (HTTP + jobs in one process).
5. **Data stores.** Atlas M0 (replica set, TLS, credentials). TiDB Cloud Starter with
   `MYSQL_SSL_MODE=verify-identity` and `MYSQL_SSL_CA=system` (public CA; chain and hostname
   verified). A TiDB compatibility spike is a Phase 2 entry criterion: collations, FKs,
   `SELECT ... FOR UPDATE`, `ON DUPLICATE KEY UPDATE`, Kysely migrator. Emails use normalised
   `utf8mb4_bin` because TiDB lacks `utf8mb4_0900_as_ci` (ADR-0005).
6. **Email.** A dedicated Gmail inbox with plus-addressing (`inbox+<routeKey>@gmail.com`),
   polled over IMAPS every 60 s with an app password. Outbound goes through the **Gmail API over
   HTTPS** (ADR-0020), because Render free blocks the SMTP ports; SMTP stays for local and
   self-hosted setups, and an optional SMTP relay (Brevo on port 2525) can back it up. Provider
   webhooks stay for paid providers (ARCHITECTURE 7.1).
7. **Protocols.** Cloudflare terminates TLS with HTTP/2/3 at the edge, so per-origin
   connection limits do not starve SSE across tabs.
8. **Self-host option kept.** nginx + docker compose: nginx serves the SPA with the same
   snippet and proxies `/api` and `/health`, setting `X-Resolve-Client-IP $remote_addr` and
   the secret through an envsubst template (`/etc/nginx/templates/default.conf.template`)
   rendered at start into a tmpfs `/etc/nginx/conf.d`. The compose stack is HTTP/1.1 (dev
   only).

**Consequences.** CSP, Trusted Types and framing protection reach production; cookies stay
first-party; direct hits on `*.onrender.com` are rejected (403) except for the probes; client
IPs cannot be spoofed by request headers. Costs: one extra edge hop per API call; Pages
Function free-tier request limits apply to API traffic; Render cold starts can delay the first
request after idle by about a minute (keep-warm ping, 75 s proxy timeout). The CI `compose-smoke` job verifies
the self-host topology. The Pages topology is verified at the first staging deploy, which
needs Harsh's approval: header/CSP E2E with `E2E_EXTERNAL=1 E2E_WEB_URL=<Pages preview URL>`,
a first-party refresh cookie, and SSE through the proxy. Revisit if the API outgrows 512 MB or
the Pages request limits.
