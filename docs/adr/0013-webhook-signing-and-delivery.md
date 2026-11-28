# ADR-0013: Webhook signing and delivery

**Context.** Inbound email webhooks must be authenticated and deduplicated; outbound webhooks
(Slack/CRM) must be verifiable by receivers and reliable without overwhelming them.

**Decision.**

- Inbound: per-provider adapter verifies the HMAC/signature over the raw body with
  `timingSafeEqual`, 5 min timestamp tolerance; dedupe via unique `inbound_receipts`.
- Outbound: `X-Resolve-Signature: t=<unix>,v1=<HMAC-SHA256(secret, t.body)>`,
  `X-Resolve-Event-Id` (receiver idempotency), per-endpoint secrets with rotation overlap.
  Delivery jobs: 10 s timeout, SafeHttpClient (SSRF guard), retries on 408/429/5xx/network
  with `random(0, min(6 h, 30 s * 2^n))` (full jitter) honouring `Retry-After`, max 10
  attempts, then dead letter with UI replay; 410 or 20 consecutive dead deliveries disable
  the endpoint.

**Consequences.** At-least-once delivery; receivers dedupe by event id. Signature scheme
mirrors widely used formats so receivers can reuse existing verification code.
