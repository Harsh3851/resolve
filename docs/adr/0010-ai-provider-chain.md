# ADR-0010: AI provider chain with graceful degradation and data protection

Status: Accepted; amended 28-11-2026 (Phase 0 review H5, L12; Phase 0 re-review N1).

**Context.** We rely on free tiers (Groq gpt-oss models, Gemini Flash-Lite, Cloudflare Workers
AI) whose limits are unverified and change without notice. AI must never block ticket intake.
Ticket text contains personal data of our tenants' end customers, and some free tiers' terms
allow the provider to use prompts and responses to improve its products (notably the Gemini
API unpaid tier). For a B2B support desk this is a contractual and regulatory constraint.

**Decision.**

- Consent: AI is a per-workspace opt-in. `ai_settings.ai_enabled` defaults to false; an owner
  or admin enables it with recorded consent (actor, timestamp, consent-text version). With AI
  disabled, no provider call is made.
- Provider allowlist (generation): `allowed_providers` defaults to `['groq']`. Gemini
  Flash-Lite and Cloudflare Workers AI generation are opt-in per workspace (`gemini_opt_in`, `workers_ai_opt_in`). The
  chain only ever contains allowed providers, including when falling back. In production,
  paid or no-training tiers are used where offered; each provider's data-use and retention
  terms are recorded in a subprocessor register (`docs/legal/subprocessors.md`, Phase 5).
  Legal review is required before AI is enabled for real tenants.
- PII minimisation before every call: strip quoted reply history and signatures; mask
  emails, phone numbers, card-like numbers (Luhn), IBANs and postal codes with typed
  placeholders; a server-side map re-inserts real values into drafts. Prompts are never
  logged.
- Chain mechanics: `LlmProvider` interface; `ProviderChain` over the allowed providers in the
  order Groq, Gemini Flash-Lite, Workers AI. Purpose budgets: triage 8 s (first provider up to
  5 s), draft 15 s; each call gets `min(provider timeout, remaining budget)`. Circuit breaker
  per provider (5 consecutive failures or > 50 % of last 20; half-open after 30 s or
  `Retry-After`). Structured outputs are validated with zod (one repair attempt, then the next
  provider). Workspace-scoped response cache in Mongo (TTL 7 d). Per-workspace daily quota
  counted in MySQL before each uncached call. Models and keys are env config; missing keys
  skip the provider. When all fail: `aiStatus=unavailable`, UI manual mode, scheduled retry.
- Retention: `ai_calls` metadata only (90 d), `ai_cache` 7 d, drafts as long as the ticket,
  provider-side per the recorded terms.
- Embeddings are separate from generation (ADR-0011, ADR-0016): in production they run on
  Cloudflare Workers AI (`@cf/baai/bge-small-en-v1.5`) as a platform subprocessor, like
  hosting, not as an opt-in provider. KB content is tenant-authored; Cloudflare states Workers
  AI inputs are not used for training. Ticket text used as a retrieval query passes through
  the same PII minimisation before embedding. Recorded in the subprocessor register.
- All outbound replies and tool executions require human approval.

**Consequences.** By default only Groq sees (masked) ticket text; workspaces that opt into more
providers gain resilience. Masking reduces draft fidelity slightly (placeholders); evals
(ADR-0014) measure it per provider. Provider adapters are thin HTTP clients (no vendor SDK
lock-in) and are tested with recorded responses.
