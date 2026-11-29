# Delivery plan

**Hard deadline: Saturday 05-12-2026, end of day: a LIVE public URL**, after full end-to-end QA, security testing and a final independent review. No day-boxing: each phase starts the moment its dependencies pass review, and independent phases run in parallel.

## Order and dependencies

1. Phase 0 foundation (+ review fixes) → Phase 1 design system + shell (parallel)
2. Phase 2 auth, tenancy, RBAC (needs 0)
3. Phase 3 tickets, inbound email, realtime board (needs 2) ‖ Phase 4 knowledge base + RAG (needs 2)
4. Phase 5 AI chain, triage, cited drafts, agent tools, approval (needs 3 + 4)
5. Phase 6 outbound webhooks + analytics (needs 3) ‖ Phase 7 chat widget (needs 3) ‖ Phase 8 evals (needs 5)
6. Phase 9 hardening: security testing (OWASP ASVS checks, authz/IDOR matrix, dependency + secret scans), performance, accessibility, DevOps
7. Release: full regression E2E, final independent review, fix all critical/high → push to GitHub (Harsh approves) → CI green → deploy (Harsh approves) → smoke + security checks against the live URL

Every phase: independent review + QA (incl. negative tests) before dependants build on it.

## Inputs from Harsh

- ✅ MySQL credentials (28-11) · ✅ Groq + Gemini keys (28-11)
- Hosting accounts (needed early, for a staging deploy well before Saturday)
- Empty GitHub repo + push approval

## Hosting decision (Harsh, 28-11): free, no card, everything must work

- Web: Cloudflare Pages (static Angular build).
- API (+ SSE, jobs): Render free web service (512 MB, 750 h/month). Kept warm by a scheduled ping every 10 min; cold start tested before release. Keep the API lean: no in-process ML in prod.
- Embeddings: Cloudflare Workers AI (bge-small-en-v1.5, free daily neurons) behind the embeddings interface; local transformers.js stays the dev/test fallback. Vector dims must match (384).
- MongoDB: Atlas M0. MySQL: TiDB Cloud Starter (MySQL-compatible, TLS required). Verify Kysely migrations on TiDB early.
- LLM: Groq (default) + Gemini (opt-in per workspace).
- Support email (no paid domain): dedicated Gmail inbox, plus-addressing `inbox+<workspace>@gmail.com`, polled via IMAP (or Gmail API) with idempotent message-id handling; outbound via Gmail SMTP app password (Brevo free as fallback). The inbound email design must support this adapter in addition to provider webhooks.
- Accounts CREATED 28-11: Cloudflare, Render (via GitHub), MongoDB Atlas, TiDB Cloud under harsh.shukla.dev@gmail.com; support inbox resolve.support.demo@gmail.com (2FA + app password still needed at deploy time).

## Learning + interview deliverables (Harsh, 29-11)

The goal is an industry-standard project Harsh can fully understand and showcase in interviews.

- Each phase adds a short "What & why" section to docs/LEARNING.md: what was built, how a request flows through it, key decisions and their trade-offs, and 3-5 likely interview questions with crisp answers grounded in the actual code (file paths).
- Final deliverable: docs/INTERVIEW-GUIDE.md: a 2-minute pitch, an architecture walkthrough, deep dives (multi-tenancy, auth/refresh rotation, SSE realtime, RAG + citations, AI provider fallback, human-approval agent, evals, deployment topology), measured numbers, "what I'd do next", and a live-demo script.
