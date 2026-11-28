# ADR-0013: Webhook authentication, signing and delivery

Status: Accepted; amended 28-11-2026 (Phase 0 review M5, M10, L12).

**Context.** Inbound email webhooks must be authenticated and deduplicated, but providers
differ: Postmark inbound has no signature (basic auth only), SendGrid Inbound Parse is
unsigned, and Mailgun signs `timestamp + token` in form fields with an account-level key.
Finding a per-channel secret must not require parsing the untrusted body first. Outbound
webhooks (Slack/CRM) must be verifiable by receivers and reliable without overwhelming them.

**Decision.**

- Inbound route: `POST /api/v1/inbound/email/:provider/:routeKey`, mounted through
  `createApp`'s `rawRoutes` (before `express.json`). `routeKey` is a 256-bit random
  per-channel URL secret looked up by its SHA-256 (constant-time comparison), so the request
  is authenticated **before** the body is parsed.
  - Postmark: per-channel HTTP basic-auth credentials in the webhook URL, verified in
    constant time.
  - SendGrid Inbound Parse: URL secret plus optional basic auth.
  - Mailgun: additionally `HMAC-SHA256(account webhook signing key, timestamp + token)` from
    the form fields, timestamps older than 5 min rejected, `token` replay cache.
  - Optional per-provider source-IP allowlist. Dedupe and replay protection via unique
    `inbound_receipts`.
- Outbound: `X-Resolve-Signature: t=<unix>,v1=<HMAC-SHA256(secret, t.body)>`,
  `X-Resolve-Event-Id` (receiver idempotency), per-endpoint secrets with rotation overlap.
  Delivery jobs: 10 s timeout, SafeHttpClient (SSRF guard), retries on 408/429/5xx/network
  with equal jitter (`cap = min(6 h, 30 s * 2^n)`, `delay = cap/2 + random(0, cap/2)`)
  honouring `Retry-After`, 14 attempts (total delivery window roughly 16 to 32 h), then dead
  letter with UI replay; 410 or 20 consecutive dead deliveries disable the endpoint.

**Consequences.** URL secrets must be treated like passwords (shown once, rotatable, redacted
from access logs). At-least-once outbound delivery; receivers dedupe by event id. The
signature scheme mirrors widely used formats so receivers can reuse existing verification code.
