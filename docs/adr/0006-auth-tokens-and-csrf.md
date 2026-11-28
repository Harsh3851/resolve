# ADR-0006: Access/refresh tokens, rotation, reuse detection and CSRF

**Context.** The SPA needs sessions that survive reloads without exposing long-lived tokens
to XSS, and the refresh route uses a cookie, which makes it CSRF-relevant.

**Decision.**

- Access: JWT HS256, 15 min, in memory only, sent as `Authorization: Bearer`. `kid` header
  allows secret rotation.
- Refresh: opaque 256-bit token, SHA-256 stored in MySQL with `family_id`; cookie `rs_rt`
  httpOnly, Secure, SameSite=Strict, `Path=/api/v1/auth`. Rotation on every use in one
  transaction. Presenting a revoked token revokes the whole family (reuse detection) and is
  audited; a 10 s grace window covers concurrent refreshes from the same client.
- CSRF for `/auth/refresh` and `/auth/logout`: SameSite=Strict, strict `Origin` allowlist
  check, and double-submit token (`rs_csrf` readable cookie echoed in `X-CSRF-Token`).
  Bearer-authenticated routes are not CSRF-able. Production serves SPA and API on one origin
  through nginx, so cookies never need SameSite=None.
- Passwords: argon2id (m=19 MiB, t=2, p=1). Email verify/reset tokens: random, hashed,
  single-use, 24 h / 30 min. Mailer is pluggable; console transport is rejected in production.

**Consequences.** A stolen refresh token is usable at most once before the family dies.
Access token theft via XSS is limited to 15 min; CSP and Angular escaping reduce XSS risk.
The SSE client cannot use native `EventSource` (no headers), see ADR-0008.
