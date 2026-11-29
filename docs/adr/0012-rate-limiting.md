# ADR-0012: Layered rate limiting

Status: Accepted; amended 28-11-2026 (Phase 0 review M2, M3, M4, L1; Phase 0 re-review N1).

**Context.** Abuse vectors: credential stuffing, scraping, widget spam, AI cost exhaustion.
B2B support teams usually sit behind one corporate NAT IP, so per-IP limits must not be the
primary control for authenticated traffic. On IPv6 one client controls a whole /64 or /56.

**Decision.** `express-rate-limit` 8 via `createRateLimiter({ name, key, windowMs, limit })`,
violations reported through the central error handler (`429 RATE_LIMITED`, IETF
`RateLimit`/`RateLimit-Policy` headers, `Retry-After`). Layers:

- Global pre-auth per-IP ceiling (DoS guard only, default 3000/min), keyed by IPv6 /56
  (`ipv6Subnet: 56`; custom keys use `ipKeyGenerator`), mounted before CORS so preflights count.
  Probes are exempt.
- Strict per-IP limits only on unauthenticated surfaces: auth (login 10 / 15 min per
  IP+email, 100 / 15 min per IP, plus 20 failures / hour per account across IPs), inbound
  webhooks, widget.
- Primary controls for authenticated traffic: per user (600/min) and per workspace
  (3000/min), Phase 2. Phase 2 adds a test with many users behind one NAT IP.
- AI daily quotas (ADR-0010).
- Client IP source (ADR-0016): in production the API accepts only proxied traffic. The edge
  (Pages Function from `CF-Connecting-IP`, or nginx from `$remote_addr`) strips client-supplied
  forwarding headers and sends `X-Resolve-Client-IP` with the shared `X-Resolve-Proxy-Secret`;
  the API verifies the secret in constant time and only then uses that IP as `req.ip`. All
  per-IP keys use it (IPv6 /56).
- `TRUST_PROXY` then only affects protocol detection. In production it accepts only a hop
  count or an explicit IP/CIDR list (`loopback`, `linklocal`, `uniquelocal` allowed); `true` is
  rejected because it lets any client spoof `X-Forwarded-For` and pick its own bucket.

Store: in-process memory while one API instance runs (Phase 0-8). Before horizontal scaling
(Phase 9) a Mongo-backed store (TTL collection with atomic `$inc`) replaces it; the limiter
factory already accepts a `store`.

**Consequences.** Until Phase 9 limits reset on restart and are per instance; acceptable for
single-instance deployments and documented as a scale-out gate.
