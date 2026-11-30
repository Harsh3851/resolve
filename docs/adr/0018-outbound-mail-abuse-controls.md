# ADR-0018: Outbound-mail abuse controls for a shared free Gmail sender

Status: Accepted (30-11-2026, Phase 3 final check FC-M1). Supersedes nothing; amends the mail
budget notes in ARCHITECTURE 7.6 and 7.7.

**Context.** Every tenant's customer replies, invites, notices, CSAT surveys and account mail
leave through ONE platform sender: a free Gmail account over SMTP (ADR-0016), about 500
messages a day, with a daily send budget of 400 kept below it. Anyone can sign up, verify an
address and create workspaces. The reviews showed three ways to hurt other tenants with that
shared quota: (1) drain it with many workspaces (sybils), so other tenants' replies wait a day;
(2) drain the new-account verification slice, so nobody can sign up; (3) use the platform as a
relay to unsolicited recipients. A single shared quota cannot give every tenant a hard guarantee
against an unbounded number of sybil accounts, so this ADR states what is guaranteed, what it
costs an attacker to break, and the long-term fix.

**Decision.**

- **Hard partitions** of the daily budget (re-review RH1), each with its own counter: priority
  mail (verify/reset of existing accounts) may use the whole budget; verification of NEW accounts
  has its own slice; replies and notices share the rest. Inside that, the reply reserve holds a
  **floor pool**; the remainder is the **burst pool** shared by replies and notices.
- **Guaranteed floor** (FC-M1). A workspace with customers who wrote in with authenticated mail
  in the last 30 days draws its first replies of the day from the floor pool, which bursts never
  touch: 5 a day for an established workspace (7+ days old, verified owner, account 30+ days old)
  from an 80-message pool, 2 a day for a young workspace from a separate 20-message pool; at most
  10 established-floor replies per account (4 young-floor replies per account, amended
  01-12-2026, FC2-L1) however many workspaces it owns. The established floor therefore holds 16
  tenants' floors every day; taking it away needs aged (30+ day) accounts with verified customers
  of their own, not throwaway sign-ups.
- **Fair share of the burst pool.** Per workspace 30 a day (young: 20), per account a
  reputation-scaled cap: 30 a day, plus 2 per distinct verified-customer DOMAIN in the last 30
  days (the owner's own domain excluded) up to +30, for accounts older than 30 days, halved when
  more than 5 % of the workspace's outbound mail failed (bounce proxy). The bonus counts domains,
  not addresses, because verified customers can be minted on an attacker-owned DKIM domain
  (amended 01-12-2026: it was +2 per verified customer up to +70). Young workspaces also share one 40-a-day pool with at most 10 per
  account. Replies to customers who never wrote in are capped at 10 per workspace per day, and
  only authenticated inbound mail makes a customer "contacted". API-key replies are charged to
  the key's creator.
- **Operator kill switch.** Named platform operators (`OPERATOR_TOKENS=label:sha256,...`; the
  audit log records who acted) can pause outbound mail globally, per workspace or per account
  (`/api/v1/ops/mail-pauses`, audited as `mail.paused` / `mail.resumed`; without a valid token
  every ops request is 404, checked before validation and limits). Paused replies are deferred
  and re-checked every 15 minutes, never dropped; account mail (verify/reset) continues unless
  the pause includes it.
- **Alerts reach a human** (FC2-L2). `daily send budget exhausted` (only when a shared pool is
  empty) and `workspace reply volume high` are emailed to `ALERT_EMAIL` through the raw SMTP
  transport (so an exhausted budget can still be reported), at most once per key per hour, and
  logged every time. Runbook: DEPLOY.md, "Operator alerts".
- **What is not guaranteed** (measured by the FC-M1 final check, 01-12-2026, with each attacker
  workspace holding verified customers and sending first in the day):
  - Young floor: with the original 10 young-floor replies per account, **2** young accounts
    (5 workspaces each) filled the 20-reply young floor and **4** also emptied the young burst
    pool, so no young tenant could reply that day. With 4 per account (amendment) the young floor
    needs **5** accounts to empty.
  - Established floor: **8** aged (30+ day) accounts with two workspaces each fill the 80-reply
    pool (8 x 10); 7 still leave every established tenant its 5. Against the threat this ADR was
    written for (2-3 aged accounts) every established tenant keeps its 5 and every young tenant
    its 2.
  - The burst pool is first come, first served within the per-tenant caps.
  - These attacks are visible (alerts above) and stoppable (kill switch); the real fix is the
    long-term one below. Accepting this residual is reasonable for the free demo tier only.

**Long-term fix (before paid tenants).** Stop sharing one sender: per-tenant sending domains
with SPF/DKIM/DMARC on a transactional provider (for example Postmark or Amazon SES with a
subaccount or configuration set per tenant), so each tenant's volume and reputation are its own
and the platform budget only covers account mail. Until then, the free sender serves the demo and
small tenants under the controls above.

**Consequences.** A heavy tenant waits for tomorrow's budget sooner than before; an established
tenant with real customers always gets its floor; operators have one switch per scope. The
numbers are defaults in `DEFAULT_MAIL_LIMITS` and are covered by `test/unit/mail-fairness.test.ts`
(the reviewer's sybil probes) and `test/integration/mail-ops.test.ts` (the kill switch).
