# Subprocessor register

Status: draft for legal review (Phase 5, 30-11-2026; platform providers added 01-12-2026,
release sweep RS-M6). ADR-0010 requires this register and a
legal review **before AI is enabled for real tenants**. Nothing below is legal advice; the
"Terms as stated" column paraphrases what each provider publishes and must be checked against
the current terms (and the tier actually purchased) by the reviewer.

| Provider                | Service and use in Resolve                                                                                                                                                        | Data sent                                                                                                                                                                                                    | When it is used                                                                                                         | Terms as stated by the provider (to verify)                                                                                                                                                      | Retention on our side                                                                                                      | Reviewed |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | -------- |
| Groq                    | LLM generation: ticket triage and the entailment check of drafts (`openai/gpt-oss-20b`), reply drafts (`openai/gpt-oss-120b` by default, `GROQ_DRAFT_MODEL`, falling back to 20b) | PII-redacted ticket subject and recent messages (`[EMAIL_1]`-style placeholders), public KB passages for drafts, redacted draft sentences with their cited passages (entailment check), fixed system prompts | Only for workspaces with AI enabled (consent recorded); default and only provider unless the workspace opts into others | Groq states that API inputs and outputs are not used to train models; check the data retention terms of the plan in use                                                                          | `ai_calls` metadata only (no prompts), workspace retention 1-90 days (default 30); `ai_cache` (masked model output) 7 days | No       |
| Google (Gemini API)     | LLM generation fallback (`gemini-3.1-flash-lite`)                                                                                                                                 | Same as Groq                                                                                                                                                                                                 | Only for workspaces that explicitly opted in (`geminiOptIn`) and allowed `gemini`; never as an implicit fallback        | The unpaid (free) tier may use prompts and responses to improve Google products and may involve human review; the paid tier does not. Production must use a paid project or keep Gemini disabled | As above                                                                                                                   | No       |
| Cloudflare (Workers AI) | LLM generation fallback (`@cf/meta/llama-3.1-8b-instruct`)                                                                                                                        | Same as Groq                                                                                                                                                                                                 | Only for workspaces that opted in (`workersAiOptIn`)                                                                    | Cloudflare states Workers AI customer content is not used to train models                                                                                                                        | As above                                                                                                                   | No       |
| Cloudflare (Workers AI) | Embeddings (`@cf/baai/bge-small-en-v1.5`, Phase 4)                                                                                                                                | KB passages (tenant-authored); ticket text used as a retrieval query, PII-minimised first                                                                                                                    | Platform subprocessor (like hosting) whenever the KB is used                                                            | As above                                                                                                                                                                                         | Vectors stored with KB chunks for the life of the document                                                                 | No       |

Region of the AI providers: Groq, Google (Gemini API) and Cloudflare Workers AI process requests
in the provider's own infrastructure; Resolve does not choose a region for them (to confirm per
plan, see the open items). Workers AI runs on Cloudflare's global network.

## Platform subprocessors (hosting, storage, e-mail, scheduling)

Deployment regions follow `render.yaml` and docs/DEPLOY-SETUP.md (Singapore everywhere the
provider lets us choose). Retention below is what Resolve keeps; the provider's own backup and
log retention depends on its plan and is an open item for the reviewer.

| Provider                                 | Purpose in Resolve                                                                                     | Data categories                                                                                                                                                                                           | Region                                                         | Retention on our side                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MongoDB Atlas (M0)                       | Document store: tickets, messages, contacts, KB documents, chunks and vectors, AI records, widget data | Customer names, e-mail addresses and message content (may contain any personal data customers write), agent replies, KB content, AI triage/draft records, widget visitor ids                              | AWS ap-southeast-1 (Singapore)                                 | For the life of the workspace (deleted with it; demo workspaces auto-deleted); TTL collections such as inbound receipts (30 d) and widget visitors expire sooner |
| TiDB Cloud (Starter)                     | Relational store: users, workspaces, memberships, sessions, API keys, audit log, settings, usage       | Member names and e-mail addresses, password hashes, session and API-key metadata (hashed secrets), IP addresses and user agents in the audit log, AI consent records (who, when, version)                 | AWS ap-southeast-1 (Singapore)                                 | Accounts and settings for the life of the account/workspace; audit log per the audit retention job (ARCHITECTURE 5); usage counters per day                      |
| Render                                   | Runs the API container (free plan); application logs                                                   | Everything the API processes passes through it in memory; logs carry request ids, workspace/user ids and error metadata (no message bodies, prompts or secrets by design, observability/logger redaction) | Singapore                                                      | Render's log retention for the plan in use (not configured by us)                                                                                                |
| Cloudflare Pages                         | Serves the web app and `widget.js`; a Pages Function proxies `/api/*` and `/health` to Render          | Static assets; proxied API traffic (all request and response data, including access tokens and refresh cookies) passes through Cloudflare's network                                                       | Cloudflare global network                                      | Nothing stored by Resolve; Cloudflare request logs per its plan                                                                                                  |
| Google (Gmail, Google Workspace account) | Support inbox: inbound e-mail over IMAP and outbound replies and notifications over SMTP; crash alerts | Customer and agent e-mail addresses, names, subjects and message bodies (with attachments metadata); alert e-mails with error summaries                                                                   | Google's infrastructure (not selectable on a consumer account) | Mail stays in the Gmail mailbox until deleted there; Resolve stores what it imports in MongoDB as above                                                          |
| cron-job.org                             | Keep-warm: calls `/health` every 10 minutes so the free Render instance does not sleep                 | The public health URL only; no personal data                                                                                                                                                              | Provider's infrastructure (to verify)                          | None                                                                                                                                                             |

## Controls

Controls that apply to every row (ADR-0010, ARCHITECTURE 9; corrected after the Phase 5 review,
docs/reviews/phase-5.md M8):

- Until this register has passed legal review, the deployment keeps tenant AI off with the server
  switch `AI_TENANT_ENABLE_ALLOWED=false` (the production default, RS-M6): enabling AI is refused
  (403 `AI_DISABLED_BY_OPERATOR`), no provider is called for any tenant (including workspaces that
  enabled AI before), and the live demo answers with recorded responses only, so visitor-typed
  text never reaches a provider. Only the operator turns it on, after the sign-off.
- **AI answers in the chat widget (ADR-0019).** When a workspace turns them on (off by default,
  recorded with actor, time and confirmation version, `widget.ai_answers_updated`), widget chat
  text of visitors (anonymous or signed in) is sent to the generation provider (Groq) in real time,
  PII-redacted, together with public KB passages; the AI answer is sent to the visitor without a
  person reviewing it, but only when every sentence is cited and judged supported. Turning PII
  redaction off stops the feature. `ai_chat_turns` stores decisions, ids, verdicts and fixed
  rule tokens only (no prompt, sentence or visitor text) and expires after 90 days (TTL), like
  `ai_calls`. As for all tenant AI, no real tenant enables this before this register
  has passed legal review (operator switch off in production).
- AI is off per workspace until an owner or admin enables it with the current consent version;
  actor, time and version are stored and audited (`ai.consent_recorded`). A new consent version
  switches AI off until it is accepted again. Opting into Gemini or Workers AI is recorded as its
  own consent event.
- A provider that is not in the workspace's allowed list (with its opt-in where required) is
  never called, including as a fallback. Gemini is also off platform-wide unless
  `AI_GEMINI_ENABLED=true`. Production enforces the paid project in code three times: the env
  parser refuses to boot with Gemini enabled but no `AI_GEMINI_PAID_TIER=true`, the AI module
  refuses a programmatic config like that, and a workspace cannot opt into Gemini where it is not
  permitted (409 `AI_PROVIDER_NOT_PERMITTED`).
- AI runs for a workspace only with recorded consent: the effective setting requires the stored
  consent time and the current consent version, so a flag switched on any other way stays off.
- **What redaction covers (best effort, pattern-based).** On by default; an admin can turn it off
  (audited, and recorded on every call-log entry). It masks: e-mail addresses (incl. plus tags),
  phone numbers (7-15 digits, international formats), Luhn-valid card numbers (spaces, dashes,
  dots), IBANs (mod-97, any case, spaced or not), UK postcodes, US ZIP+4, labelled 5-6 digit codes
  and Indian PIN codes after a place name, street addresses with a common street suffix, Aadhaar,
  PAN, SSN and passport-style numbers, UPI ids, pasted passwords/one-time codes and common API-key
  formats, and the customer's known name and e-mail anywhere in the text. It does NOT detect
  free-text personal data (other people's names, health or order details described in words),
  unusual formats, or data inside attachments. Quoted reply history and signatures are stripped.
- **Payment card data is not stored.** Before any message, ticket subject or quarantined mail is
  written, full card numbers are masked to their last four digits and card security codes are
  removed (`infra/privacy/card-mask.ts`), so they never reach a provider, a webhook, an export or a
  backup. Attachments and unparseable raw mail are not scanned.
- **What is not redacted.** Knowledge-base passages are sent as written (tenant-authored); they are
  scanned for prompt injection at ingest and at retrieval, and flagged passages are never sent.
  With redaction turned off, ticket text is sent unmasked.
- **What is stored.** The call log (`ai_calls`) keeps metadata only (no prompts, no outputs).
  The response cache (`ai_cache`, 7 days) holds validated model output with placeholders, and only
  when redaction is on: with redaction off nothing is cached. Drafts and triage summaries are
  stored with real values re-inserted (never inside links; cards, IBANs and ids only as the last
  four characters; secrets never); they currently have no deletion path of their own (open item
  L6: ticket and workspace deletion must remove them).
- Provider keys are never logged or stored outside the environment.
- Nothing produced by a model is sent to a customer or executed without a member's approval;
  drafts with held-back sentences need an explicit acknowledgement or an edit.

Open items for the reviewer (unknown today, not to be assumed): each provider's retention period
for API inputs, processing locations and transfer basis (GDPR SCCs, India DPDP Act), the DPA to
sign per provider and its sub-subprocessors, and whether the Groq plan in production offers zero
data retention. The register stays a draft until a legal review signs these off; no real tenant
may enable AI before that.
