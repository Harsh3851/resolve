# ADR-0014: Evals in CI

**Context.** Triage accuracy and grounding must not regress silently, but CI cannot depend on
volatile free-tier LLM APIs or expose secrets to forked PRs.

**Decision.** `evals/` contains a synthetic labelled set (no real customer data). On every PR:
retrieval metrics (recall@8, MRR) computed live with local embeddings (deterministic), and
triage/grounding metrics computed from recorded provider responses (cassettes keyed by
prompt hash). Thresholds stored in `evals/thresholds.json`; regressions fail the build.
A scheduled/manual workflow runs against live providers with repository secrets, reports
per-provider metrics and opens a PR to refresh cassettes.

**Consequences.** PR CI is fast, free and deterministic; prompt changes require re-recording
cassettes (a stale cassette fails loudly as a cache miss rather than calling the network).
