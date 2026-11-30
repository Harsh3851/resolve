# Subprocessor register (AI and embeddings)

Status: draft for legal review (Phase 5, 30-11-2026). ADR-0010 requires this register and a
legal review **before AI is enabled for real tenants**. Nothing below is legal advice; the
"Terms as stated" column paraphrases what each provider publishes and must be checked against
the current terms (and the tier actually purchased) by the reviewer.

| Provider                | Service and use in Resolve                                                       | Data sent                                                                                                                             | When it is used                                                                                                         | Terms as stated by the provider (to verify)                                                                                                                                                      | Retention on our side                                                                                                      | Reviewed |
| ----------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | -------- |
| Groq                    | LLM generation (`openai/gpt-oss-20b` by default): ticket triage and reply drafts | PII-redacted ticket subject and recent messages (`[EMAIL_1]`-style placeholders), public KB passages for drafts, fixed system prompts | Only for workspaces with AI enabled (consent recorded); default and only provider unless the workspace opts into others | Groq states that API inputs and outputs are not used to train models; check the data retention terms of the plan in use                                                                          | `ai_calls` metadata only (no prompts), workspace retention 1-90 days (default 30); `ai_cache` (masked model output) 7 days | No       |
| Google (Gemini API)     | LLM generation fallback (`gemini-3.1-flash-lite`)                                | Same as Groq                                                                                                                          | Only for workspaces that explicitly opted in (`geminiOptIn`) and allowed `gemini`; never as an implicit fallback        | The unpaid (free) tier may use prompts and responses to improve Google products and may involve human review; the paid tier does not. Production must use a paid project or keep Gemini disabled | As above                                                                                                                   | No       |
| Cloudflare (Workers AI) | LLM generation fallback (`@cf/meta/llama-3.1-8b-instruct`)                       | Same as Groq                                                                                                                          | Only for workspaces that opted in (`workersAiOptIn`)                                                                    | Cloudflare states Workers AI customer content is not used to train models                                                                                                                        | As above                                                                                                                   | No       |
| Cloudflare (Workers AI) | Embeddings (`@cf/baai/bge-small-en-v1.5`, Phase 4)                               | KB passages (tenant-authored); ticket text used as a retrieval query, PII-minimised first                                             | Platform subprocessor (like hosting) whenever the KB is used                                                            | As above                                                                                                                                                                                         | Vectors stored with KB chunks for the life of the document                                                                 | No       |

Controls that apply to every row (ADR-0010, ARCHITECTURE 9):

- AI is off per workspace until an owner or admin enables it with the current consent version;
  actor, time and version are stored and audited (`ai.consent_recorded`).
- A provider that is not in the workspace's allowed list (with its opt-in where required) is
  never called, including as a fallback.
- PII redaction is on by default (emails, phone numbers, Luhn-checked cards, IBANs, postcodes,
  street addresses, the customer's known name and email); an admin can turn it off, which is
  audited and recorded on every AI call log entry.
- Prompts and provider keys are never logged or stored; the call log keeps metadata only.
- Nothing produced by a model is sent to a customer or executed without a member's approval.

Open items for the reviewer: confirm each provider's current retention period for API inputs,
the processing locations, the DPA to sign per provider, and whether the Groq plan in production
offers zero data retention.
