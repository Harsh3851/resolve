# ADR-0006: Access/refresh tokens, rotation, reuse detection and CSRF

Status: Accepted; amended 28-11-2026 (Phase 0 review M8, M12; Phase 0 re-review N1).

**Context.** The SPA needs sessions that survive reloads without exposing long-lived tokens
to XSS, and the refresh route uses a cookie, which makes it CSRF-relevant.

**Decision.**

- Access: JWT HS256, 15 min, in memory only, sent as `Authorization: Bearer`. `kid` header
  allows secret rotation. `authenticate` also rejects users with `disabled_at` (cached 30 s,
  evicted cluster-wide by the `user.disabled` system event).
- Refresh: opaque 256-bit token; only its SHA-256 (`BINARY(32)`) is stored, with `family_id`
  and `family_created_at` (absolute family cap 90 d). Cookie `__Secure-rs_rt`: httpOnly,
  Secure, SameSite=Strict, `Path=/api/v1/auth`. Rotation on every use in one transaction
  (`SELECT ... FOR UPDATE`).
- Reuse detection: presenting a revoked token revokes the whole family and is audited.
  Grace window: if the presented token was replaced less than 10 s ago and the request has
  the same user agent and the same IP /24 (IPv4) or /56 (IPv6), the server issues a **new
  sibling** in the same family. Raw tokens are never stored, so nothing is returned from
  storage. A grace-window refresh from a different UA or network counts as reuse.
- CSRF for `/auth/refresh` and `/auth/logout`: SameSite=Strict, strict `Origin` allowlist
  check, and a family-bound double-submit token: cookie `__Host-rs_csrf` (readable, Secure,
  SameSite=Strict, `Path=/`) holds `HMAC-SHA256(CSRF_SECRET, family_id)`. The server requires
  `X-CSRF-Token` to equal the cookie AND the HMAC to match the family of the presented refresh
  cookie. Bearer-authenticated routes are not CSRF-able.
- One origin, always (ADR-0016): in production the Cloudflare Pages Function proxies `/api/*`
  to the Render API, so both cookies are first-party on the Pages host; self-hosted, nginx
  does the same. Cross-site cookies (SameSite=None, third-party) are never used.
- Passwords: argon2id (m=19 MiB, t=2, p=1) behind a concurrency semaphore (2 on the 512 MB
  production instance). Email
  verify/reset tokens: random, hashed, single-use, 24 h / 30 min. Mailer is pluggable;
  console transport is rejected in production.

**Consequences.** A stolen refresh token is usable at most once before the family dies.
Access token theft via XSS is limited to 15 min; CSP, Trusted Types and Angular escaping
reduce XSS risk. `__Host-` (CSRF cookie) stops subdomains and insecure origins from
planting or overwriting it. `__Secure-` (refresh cookie) only guarantees Secure; a sibling
subdomain of a custom domain could still add a second `__Secure-rs_rt` with a narrower path. The
family-bound CSRF HMAC already prevents session fixation, and the API treats duplicate
`__Secure-rs_rt` / `__Host-rs_csrf` names in one Cookie header as an attack (400, both cleared;
Phase 2 review L3). The SSE client cannot use native `EventSource` (no headers), see
ADR-0008.
