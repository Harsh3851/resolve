# ADR-0010: AI provider chain with graceful degradation and data protection

Status: Accepted; amended 28-11-2026 (Phase 0 review H5, L12; Phase 0 re-review N1) and
30-11-2026 (Phase 5 implementation notes and quality round below) and 01-12-2026 (review fixes).
Amended by [ADR-0019](0019-widget-ai-answers.md) (widget AI answers): grounded, judged AI answers in
the chat widget are the one outbound reply sent without human approval.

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

**Phase 5 implementation notes (30-11-2026).** Code: `apps/api/src/modules/ai/`.

- Quotas: the per-workspace daily quota (`workspaces.ai_daily_quota`, plan-level, default 200
  AI operations per UTC day) is an atomic reservation in MySQL `usage_counters`: `INSERT IGNORE`
  of the day row, then `UPDATE ... SET count = count + 1 WHERE ... AND count < quota` (one
  statement per claim, so concurrent callers never exceed it). A reservation is refunded when no
  provider produced a usable answer; cache hits are free. Tokens in/out are counted in the same
  table. In addition, a platform-wide daily request budget per provider
  (`AI_DAILY_BUDGET_GROQ|GEMINI|WORKERS_AI`, defaults 900/450/1000, below the free tiers) is a
  reservation in the durable Mongo `quota_counters` store; an exhausted provider is skipped like
  an open circuit.
- Chain: a transient failure (429, 5xx, network) gets one same-provider retry after equal-jitter
  backoff or a Retry-After of at most 2 s; a longer Retry-After opens that provider's breaker for
  its duration. A timeout is not retried on the same provider (it already used its slice of the
  purpose budget). Invalid output gets one repair turn on the same provider (the zod issues, not
  the data, are sent back), then the next allowed provider.
- Cache: `ai_cache` documents are keyed by (workspace, SHA-256 of purpose + prompt version +
  system + user prompt, provider model) and hold the validated, PII-masked output. An explicit
  "regenerate" bypasses it.
- Redaction (`modules/ai/privacy/redact.ts`) adds street addresses and the conversation's known
  identifiers (customer name and email) to the Phase 4 minimiser, with one placeholder map per
  prompt. Restoring placeholders in drafts re-inserts real values, except card numbers and IBANs,
  which come back as "card ending 1234". Redaction can be turned off by an admin (audited, and
  recorded on every call log entry).
- Prompt-injection defences: untrusted text in content-addressed delimited blocks (the boundary
  id is a hash of the content, marker-like sequences are neutralised), fixed system prompts with
  a canary (output containing it is discarded), a heuristic detector (a suspected injection never
  yields tool proposals and never changes the ticket priority), zod-validated outputs and an
  allowlist of typed tool calls. Every reply and every tool execution needs a member's approval;
  unverified senders need an explicit confirmation on top.
- Call log: `ai_calls` entries carry a per-entry `expiresAt` from the workspace's retention
  setting (1-90 days, default 30; shortening it prunes older entries at once) instead of a fixed
  90-day TTL.
- Outbound tool calls use the SafeHttpClient (`infra/http/safe-http-client.ts`) built on
  node:http(s) with a pinned custom `lookup` (no undici dependency), per-family IP block lists,
  allowlisted host, signed requests (`X-Resolve-Signature: t=..,v1=HMAC(secret,
t.METHOD.path.sha256(body))`), no redirects, a deadline and a 64 KB response cap.

**Phase 5 quality round (30-11-2026).** Measured on a tune set and on a held-out set written
before any prompt change (`apps/api/evals/ai`, before: `baseline-v1.json`, after: `baseline.json`).

- Drafts (`draft-v3`) are a list of sentences, each with its own `sources`. The ground check works
  per sentence and **removes** every factual sentence without a valid source (flag
  `uncited_claims`); a draft whose every claim was removed becomes "no confident answer". Amounts,
  numbers, time frames and money words (refund, credit, approved, within, days...) always count
  as factual, and e-mail addresses, phone numbers and bare domains not found in the sources are
  flagged like links. A free-text reply with inline `[n]` markers is still accepted (fallback).
- Drafts try `GROQ_DRAFT_MODEL` (default `openai/gpt-oss-120b`) first and fall back to
  `GROQ_MODEL` on the same provider. Breakers are per (provider, model), because free-tier rate
  limits are per model; the platform request budget stays per provider.
- Triage (`triage-v2`): explicit priority rubric with invented examples, keyword signals computed
  by rules and shown to the model as hints, an optional per-workspace priority rubric written by
  admins, and abstention: below the confidence floor a field is left for a person and listed in
  `abstained`.
- Configuration: Gemini is ignored unless `AI_GEMINI_ENABLED=true`, and production refuses to boot
  with it unless `AI_GEMINI_PAID_TIER=true`; Workers AI generation needs `AI_WORKERS_AI_ENABLED`.

**Phase 5 review fixes (01-12-2026, docs/reviews/phase-5.md).** No single check is the only
guard. KB passages are untrusted input: scanned at ingest and retrieval, flagged ones never sent
to a model, placeholder tokens in them neutralised. Draft sentences pass an output policy
(unsupported citations by a lexical entailment proxy, unsupported refund/approval promises,
credential requests, foreign links/contacts); held-back sentences need an explicit, recorded
acknowledgement on the final text before any send (422 otherwise), and stale drafts are refused.
Tool proposals need corroboration by the customer's own text; priority is applied only when
confident, without an injection signal (rules or the triage model's own verdict) and, when
raised, corroborated by keyword signals; otherwise it is a suggestion. Each workspace gets a fair
share (default 25 %) of each provider's daily budget. The cache is skipped when redaction is off.
Client refusals do not open breakers. Tool calls are https-only on ports 443/8443. AI counts as
enabled only with the current consent version. `AI_REPLAY_CASSETTES` (test only) replays recorded
output through the real code paths.

**Release fixes (01-12-2026, release security RS-M6).** The "legal review before real tenants"
rule is a server switch, not a document: `AI_TENANT_ENABLE_ALLOWED` (default false in production,
true in dev/test). Off, enabling AI answers 403 `AI_DISABLED_BY_OPERATOR`, the effective settings
read by every AI entry point say disabled (the stored consent is kept, so turning the switch on
resumes AI without a new consent), and the gateway refuses before cache or provider. Demo
workspaces are exempt from the settings gate because their data is synthetic and they are purged
after the TTL, but their provider wrapper serves only labelled recorded responses while the
switch is off; visitor-typed text never leaves the platform. Rejected: hiding the toggle in the
UI only (an API call bypasses it), and refusing demo AI entirely (the demo would lose its main
flow for no privacy gain, since recorded responses make no network call).

**Release fixes, budgets and failures (01-12-2026).** Groq's free tier limits tokens per day as
well as requests, so the platform budget counts both: `AI_DAILY_TOKEN_BUDGET_GROQ` (180 000) is
checked before each call with an estimate (prompt characters / 4 plus the completion cap) and
charged afterwards with the tokens the response reports; a call that would not fit is skipped
like an open circuit (the existing degradation to "AI unavailable" and retry jobs), operators
are warned at 80 % and when it is spent. The `x-ratelimit-*` headers were not used: Groq reports
per-minute tokens and per-day requests there, not tokens per day. A 401/403 (bad or revoked key)
is now reported (error log and `ALERT_EMAIL`, once per provider per 15 minutes) and ends that
provider for the run instead of retrying its second model with the same key. Gemini requests
set the thinking level per model family (Gemini 3 Flash/Flash-Lite `minimal`, Pro `low`,
Gemini 2.5 Flash/Flash-Lite `thinkingBudget: 0`), so the fallback answers inside the triage
budget.

**Review fixes (02-12-2026).** The token budget was one platform pool, so one busy workspace
could spend it and leave every tenant without AI until midnight UTC. Tokens now follow the
request fair share: a call atomically takes its estimate from the platform total, the
workspace's share (widget slice apart) and, past a light allowance, the busy pool capped at
80 %, and the grant is settled to the real cost afterwards. A response without usage is charged
its estimate, and a timeout, 5xx, 429 or dropped connection at least its prompt, since the
provider may have processed it; a rejected key or request costs nothing. Gemini's 400
`API_KEY_INVALID` counts as a rejected key.

**Re-review (03-12-2026).** The widget token slice was a separate key at a fifth of the
workspace share: 180 000 x 0.25 x 0.2 = 9 000 Groq tokens, two or three answers of the AI-first
widget chat (ADR-0019) a day. It is now a sub-limit inside the share: widget calls take from
`ai:tokens:groq:<ws>` (45 000) AND `ai:tokens:groq:<ws>:widget` (half of the share, 22 500).
One chat answer is a chat call (~1 040 prompt + ~120 completion tokens in the chat eval
cassettes, estimate ~1 450 with the 350-token cap) and a verification (~450 + ~60, estimate
~800): about 1 700 tokens, so 22 500 tokens are about 13 answers (about 10 with four
500-character thread messages). For tokens a tenant still gets at most its 25 % in total, and
agents keep at least the other half of the share for drafts. Requests are not nested that way:
widget requests keep their own key (`:widget`, a fifth of the request share: 45 of 900, about 22
answers) next to the main share (225 of 900), so a tenant can make 270 requests, 30 % of the
provider's request budget, and its tokens still cap it at 25 %. A counter call that throws midway
now gives back every unit the call had taken; a settle write that fails midway moves the counters
already settled back to the estimate, and a budget store that throws refuses the call (no provider
call, the operation's quota unit is given back).
