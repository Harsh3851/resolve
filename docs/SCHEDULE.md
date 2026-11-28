# Delivery schedule (target: Sunday 06-12-2026)

| Day | Date | Work (parallel tracks) | Gate |
|---|---|---|---|
| Sat | 28-11 | Phase 0 review fixes · Phase 1 design system + shell | Phase 0 review closed |
| Sun | 29-11 | Phase 2 auth, tenancy, RBAC (API + web) | Phase 1 review |
| Mon | 30-11 | Phase 3 tickets, inbound email webhook, realtime board | Phase 2 review + QA |
| Tue | 01-12 | Phase 3 finish · Phase 4 knowledge base + RAG (parallel) | Phase 3 review + QA |
| Wed | 02-12 | Phase 5 AI provider chain, triage, cited drafts, agent tools, approval (needs Groq + Gemini keys) | Phase 4 review |
| Thu | 03-12 | Phase 6 outbound webhooks + analytics · Phase 7 chat widget (parallel) | Phase 5 review + QA |
| Fri | 04-12 | Phase 8 evals in CI · Phase 9 hardening (security, perf, a11y, DevOps) | Phase 6/7 review |
| Sat | 05-12 | Full regression QA + final independent review, fix critical/high · push to GitHub after Harsh's approval, CI green | Final review |
| Sun | 06-12 | Buffer · deploy (after approval) · README polish, screenshots, demo video | Done |

Inputs needed from Harsh: Groq + Gemini keys by Tue 01-12 (`~/.config/resolve/ai.env`); empty GitHub repo + push approval by Sat 05-12; hosting accounts decision (e.g. MongoDB Atlas M0, a free MySQL host, Cloud Run/Render) by Fri 04-12.
