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

**Amendment (01-12-2026, Phase 8 as built).** Thresholds live in `apps/api/evals/thresholds.json`
(direction, tolerance against the committed baseline, absolute floor/ceiling per metric). Besides
the cache miss, cassettes carry a prompt fingerprint (`apps/api/evals/ci/cassette-fingerprints.json`)
so a template change fails before replay with the re-record steps, and replay runs with network
access to anything but loopback blocked. The nightly live eval uploads refreshed cassettes as an
artifact instead of opening a pull request (no write token in CI); committing them is a human
step. Wall-clock timing tests also moved to the nightly workflow.
