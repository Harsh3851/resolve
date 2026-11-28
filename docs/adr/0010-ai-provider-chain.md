# ADR-0010: AI provider chain with graceful degradation

**Context.** We rely on free tiers (Groq gpt-oss models, Gemini Flash-Lite, Cloudflare Workers
AI) whose limits are unverified and change without notice. AI must never block ticket intake.

**Decision.** `LlmProvider` interface; `ProviderChain` tries Groq -> Gemini Flash-Lite ->
Workers AI. Each provider has a timeout (15 s, total budget 30 s) and a circuit breaker
(5 consecutive failures or > 50 % of last 20; half-open after 30 s or `Retry-After`).
Structured outputs are validated with zod (one repair attempt, then next provider).
Workspace-scoped response cache in Mongo (TTL 7 d). Per-workspace daily quota counted in
MySQL before each uncached call. Models and keys are env config; missing keys skip the
provider. When all fail: `aiStatus=unavailable`, UI manual mode, scheduled retry.
All outbound replies and tool executions require human approval.

**Consequences.** Output quality varies by provider; evals (ADR-0014) run per provider to
expose gaps. Provider adapters are thin HTTP clients (no vendor SDK lock-in) and are tested
with recorded responses.
