# ADR-0020: Outbound mail over the Gmail API (HTTPS) on Render free

Status: Accepted (01-12-2026, launch blocker P0). Supersedes the outbound half of ADR-0016 item 6.
Amended 03-12-2026 (production QA finding F2): Gmail replaces our Message-ID; see "Threading".

**Context.** ADR-0016 sent production mail through Gmail SMTP (port 465) with an app password,
Brevo SMTP as fallback. Render's free web services block outbound traffic on ports 25, 465 and
587 (render.com/docs/free), so every verification mail, reply and alert would time out after
deploy. The support mailbox is a free Gmail account (`resolve.support.demo@gmail.com`); the
hosting must stay free and card-free. Inbound mail (IMAPS, port 993) is not blocked and stays as
it is.

**Options.**

1. Gmail API `users.messages.send` over HTTPS with OAuth 2.0 (refresh token, scope
   `gmail.send`). Same mailbox, same From address, same ~500/day limit, no new vendor.
2. A transactional mail API (Brevo, Resend, Mailjet) over HTTPS. A new subprocessor and DNS
   work for a custom domain; a `gmail.com` From address cannot be authenticated by them (DMARC).
3. SMTP on a non-blocked port (Brevo offers 2525). Works, but still a second vendor, and the
   From address problem of option 2.
4. A paid Render instance (SMTP ports open). Not free.

**Decision.** Option 1, as `MAIL_TRANSPORT=gmail_api` (`apps/api/src/infra/mail/gmail-api.ts`):

- **Same message bytes, except the Message-ID.** The RFC 822 message is built by nodemailer (its
  stream transport: MailComposer plus the same Mailer pipeline as SMTP) from the shared
  `nodemailerMessage()`, so Date, In-Reply-To/References, From display name, plus-addressed
  Reply-To and the `X-Resolve-Mailer` loop marker are identical to what the SMTP transport
  sends. The message is composed once per send, so retries post the same bytes. The Message-ID
  we put in it does not survive: `messages.send` replaces it with Gmail's own
  (`<CA...@mail.gmail.com>`), seen on the first production mails. See "Threading".
- **Auth.** OAuth client id + secret and a refresh token (`GMAIL_CLIENT_ID`,
  `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`). The access token is cached until 60 s before
  expiry, refreshed once when a send gets 401, and concurrent sends share one refresh. The token
  response must carry `gmail.send`. The refresh token is obtained once with
  `scripts/gmail-refresh-token.mjs` (loopback flow with PKCE, gmail.send only). The OAuth
  consent screen must be **In production**: a "Testing" app's refresh tokens expire after 7
  days.
- **Timeouts and retries.** 15 s per request. Only failures where Gmail cannot have accepted
  the message are retried in-process (3 attempts, equal-jitter backoff from 500 ms, a provider
  `Retry-After` honoured from 500 ms up to 10 s): connect-phase errors (connection refused, DNS
  failure), 408, 429 and 503. Beyond that the error goes to the job queue, whose own backoff
  and dead letter apply (ADR-0009). A send whose outcome is unknown (timeout, connection reset
  or closed after the request was sent, Gmail 500/502/504) is never retried in-process, so one
  attempt posts the message at most once; the queue's later attempt resends it. Each accepted
  send gets its own Message-ID from Gmail, so if the first one had been accepted the customer
  receives the reply twice: a rare duplicate is accepted (at-least-once, as with SMTP).
- **Failure classes** (`MailTransportError.kind`): `permanent` (400 `invalidArgument` or
  `badRequest`, 413: this message can never be sent) dead-letters the reply at once; `quota`
  (429, 403 rate-limit reasons) defers the reply without spending an attempt, like our own
  budget (ADR-0018): to the advised reset time, floored at 60 s and capped at 24 h, or 1 h when
  Gmail gives none; `auth` (revoked refresh token, missing scope, 401 after a refresh, 403, 400
  `failedPrecondition` and other account-level 4xx) is not the message's fault, so the reply is
  deferred without spending an attempt and re-checked every 15 minutes until the
  configuration is fixed, with an error log each time (DEPLOY.md "Incidents and alerts");
  `transient` (network, timeout, 5xx) is retried by the queue and dead-lettered after
  `MAIL_SEND_MAX_ATTEMPTS`.
- **No secrets in logs or errors.** Only Gmail's status and machine-readable reason are logged
  and stored in delivery errors; Gmail's free text (which may echo addresses) is dropped.
- **Config.** `gmail_api` requires the three variables in every environment; production accepts
  `gmail_api` or `smtp` (self-hosting; on Render a boot warning names the port block). The
  optional `SMTP_FALLBACK_*` relay still applies behind the Gmail API (Brevo's port 2525 is not
  blocked), but only for failures where Gmail certainly did not send the message and that are
  not `permanent` or `quota` (connect errors, 503, `auth`); otherwise the Gmail error is
  rethrown, so the dead letter, the quota deferral and the no-duplicate rule still hold. `render.yaml` sets `gmail_api`; local development, tests and the compose stack keep
  `outbox`/`smtp`.

**Threading (amended 03-12-2026).** The id stored with an outbound message
(`<ulid@MAIL_MESSAGE_ID_DOMAIN>`) is the one we sent, not the one the customer's mailbox holds,
and it cannot be learned from the send: the response carries Gmail's internal message and thread
ids, and reading the message back needs a scope beyond `gmail.send`. Threading therefore never
depends on the stored id of our own mail:

- **Outbound In-Reply-To** is the customer's own latest message, for replies and for the CSAT
  survey (the survey used to point at our last reply, an id the customer never received).
- **Outbound References** are the stored ids of the conversation plus every id the customer's
  mail quoted in its In-Reply-To/References (RFC 5322 3.6.4: the parent's References, then the
  parent). The quoted ids are our own mail as the customer's mailbox knows it, so Gmail's ids
  enter the chain with the customer's first reply. The stored ids of our own mail stay in the
  list; under this transport no mailbox knows them and clients ignore them. The header holds
  at most 20 ids: the conversation's own stored ids are kept first (newest 20), and the newest
  quoted ids fill what is left (`referencesWindow`).
- **Inbound matching** (`TicketService.threadTarget`), in order: In-Reply-To/References against
  stored Message-IDs (the customer's own earlier mail is in References of any normal reply);
  the reply token in the plus-addressed Reply-To (present whenever the customer used "Reply");
  then, for a known sender, ids that the sender's earlier mail quoted (so a reply that carries
  only Gmail's id and no token still threads once one reply has reached the ticket). That last
  step reads only **authenticated** mail of that sender (`email.senderVerified`), from the last
  180 days (`QUOTED_ID_LOOKBACK_MS`), and picks the newest such mail whose ticket is not in the
  trash. Unauthenticated mail is stored under the address it claims, so it must never be
  evidence: otherwise a spoofed mail quoting an id would pull the real customer's later mail
  onto the spoof's ticket. The lookup is served by the messages index
  `{ workspaceId, authorId, createdAt }` (one customer's mail in the window, in index order);
  an integration test checks the plan. The rule that a mail continues a conversation only when
  its sender is that conversation's customer and passed authentication applies to every step.
- **Not covered.** (a) The first reply to a conversation with no customer mail in it yet (a
  ticket an agent opened), sent to an address without the token and quoting only Gmail's id:
  it opens a new ticket. (b) Two of our mails in a row in such a conversation do not thread in
  the customer's mailbox, because the second cannot name the first. Both need Gmail's id
  before the customer has replied. There is no subject (`[#n]`) fallback: a subject is not
  evidence of which conversation a mail belongs to.
- **Options not taken.** Reading the Sent copy over IMAP (matched by a private header) would
  give Gmail's id shortly after each send and close both gaps, at the cost of a second mailbox
  to poll, a folder name that depends on the account's language, and a path that only exists
  where inbound is IMAP on the same mailbox; it can be added on top of the rules above. Passing
  Gmail's `threadId` on send only groups the mail in our own Sent folder, does nothing for the
  recipient, and makes a send fail when the thread no longer exists.
- SMTP and the outbox keep the Message-ID, so for them the ids a customer quotes from this
  conversation are the stored ids. Two things still differ from before for every transport: the
  survey's In-Reply-To is the customer's latest mail, and ids the customer quoted from other
  threads (a mail that continues a conversation held elsewhere) now appear in References, after
  the stored ids have taken their places in the 20-id window.

**Consequences.** Mail works on Render free with the existing mailbox and From address; Gmail's
sending limit (about 500 a day for a free account, shared by everything that mailbox sends) and
our 400/day budget are unchanged. New operational duties: the Google Cloud project and OAuth
client (DEPLOY-SETUP.md section 5); a revoked or expired refresh token stops outbound mail until
a new one is set (the error log names it; fatal alerts cannot be mailed through the same broken
transport, so Render's own notifications and the readiness monitor cover that window). Google
may require app verification for sensitive scopes; for a single mailbox owned by the developer,
an unverified "In production" app works with a warning screen at consent time.
