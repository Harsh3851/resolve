# ADR-0017: API keys of departed or demoted members are revoked

Status: Accepted (29-11-2026, Phase 2 review M2 and M1).

**Context.** Workspace API keys (`rs_sk_...`) authenticate on their own: they outlive the
session and the membership of the person who minted them. The Phase 2 review showed that an
admin who was removed kept workspace access through keys they had created, and that keys minted
by a pre-hijacked (unverified) account survived the real owner's password reset.

**Decision.**

- When a member is removed, leaves, or is demoted to a role without `apiKeys.manage` (agent,
  viewer), every live key whose `created_by` is that member in that workspace is revoked in the
  same transaction as the membership change, with one `api_key.revoked` audit entry per key
  (`meta.reason`: `member_removed`, `member_left`, `member_demoted`). Caches on every instance
  are evicted through the `api_key.revoked` system event.
- A password reset (proof of control of the mailbox) revokes every key the user minted in any
  workspace (`meta.reason: password_reset`), together with every session.
- Unverified accounts cannot mint keys.
- Re-review RL5 (29-11-2026): the reset rule is kept for every account, not only accounts that
  were unverified before the reset. Reason: in the pre-account hijack the victim may already
  have clicked the verification link of the attacker's account, so "verified before the reset"
  does not prove that the person resetting minted the keys. The cost (an admin who forgot their
  password must re-issue integration keys) is accepted; each revocation is in the workspace audit
  log with `meta.reason: password_reset`, and the reset mail is the user's own action.
- Ownership transfer keeps the former owner's keys (they stay admin, which may manage keys).

**Consequences.** Integrations built on a departing member's key stop working at once; owners
must re-issue keys under a remaining admin. This is the safe default for a support desk holding
customer data; a "transfer key ownership" action can be added later if needed.
