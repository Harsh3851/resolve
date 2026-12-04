# Embedding the Resolve chat widget

This guide is for the company that adds the widget to its own website. Workspace owners and
admins find the publishable key under Settings, Widget.

## 1. Add the script

```html
<script src="https://<your Resolve host>/widget.js" data-workspace-key="rs_pk_..." async></script>
```

- `data-api`: the Resolve API origin, when it differs from the script's origin.
- The page's origin must be in the widget's **allowed origins** (exact `https://host[:port]`).
  Any other site gets no widget.
- Content Security Policy on your page: allow the script host in `script-src`, the API origin
  in `connect-src`, and `blob:` in `img-src`. The widget needs no `unsafe-inline` or
  `unsafe-eval`, and it works with Trusted Types: it never writes HTML strings into the page.
- Why `blob:`: images in the conversation (and a picked file before it is sent) are fetched from
  the API with the visitor's token and shown through `blob:` URLs, because a plain image URL
  cannot carry the token. Without `blob:` in `img-src` the widget still lists every file, as a
  chip with its name, size and a download button, just without the preview. For example:

  ```text
  script-src 'self' https://<your Resolve host>; connect-src https://<Resolve API origin>;
  img-src 'self' data: blob:
  ```

## 2. Signed-in customers (identity verification)

When the visitor is signed in on your site, your **backend** signs their email with the widget's
identity secret. The secret is shown once in Settings, Widget, and must never reach the browser.
Use the expiring form:

```text
expires   = now + 1 hour, in Unix seconds (at most 24 h ahead)
signature = hex(HMAC-SHA256(identitySecret, email + "|" + expires))
```

The email must be trimmed and lower-cased exactly as you send it. Then add it to the tag:

```html
<script
  ...
  data-user-email="priya@customer.example"
  data-user-name="Priya"
  data-user-expires="1764590400"
  data-user-signature="4f1c..."
></script>
```

Or set it from JavaScript after the page loads:
`Resolve.identify({ email, name, expires, signature })`.

Every signature must expire. `expires` must be in the future and at most 24 hours ahead (five
minutes of clock difference with our servers are tolerated on both bounds), and is part of the
signed message. A signature with a past or too distant `expires`, or one whose `expires` was
changed after signing, gets `401 IDENTITY_INVALID`. Mint a fresh signature on every page render;
one hour is a good default.

How each identity mode behaves:

- **off:** emails sent by the page are ignored.
- **optional:** a valid signature makes the email the ticket's customer; without one, or with an
  old-style signature without `expires`, the visitor stays anonymous.
- **required:** anonymous visitors cannot chat; an old-style signature gets
  `401 IDENTITY_EXPIRY_REQUIRED`.

**Migrating from the signature without an expiry (since 02-12-2026).** The older form,
`hex(HMAC-SHA256(identitySecret, email))`, worked like a password for that customer until the
secret was rotated, so it no longer identifies anyone. In `optional` mode visitors whose page
still sends it chat anonymously (their tickets are not linked to the customer); in `required`
mode they are refused with `401 IDENTITY_EXPIRY_REQUIRED` ("The identity signature must carry
`expires` ..."). To migrate: on your server, sign `email + "|" + expires` with `expires` set an
hour ahead, send `expires` (`data-user-expires` or `Resolve.identify`), and deploy; nothing
changes in Resolve. Sites in `required` mode should switch to `optional` while they deploy, then
back.

If a secret may have leaked, rotate it in Settings, Widget. Every older signature stops working.

## 3. Sign-out and shared devices

Call `Resolve.reset()` when your site signs a user out. It forgets the visitor's chat session in
that tab, so the next person on the same device does not see the previous conversation.

The widget also discards a stored session when the signed-in email on the page changes or
disappears, or when the signature has expired. A new signature for the same email, minted on each
page view, keeps the conversation. `Resolve.reset()` additionally covers anonymous visitors.

Other calls: `Resolve.open()`, `Resolve.close()`.

## 4. Host-page security (threat model)

The widget runs inside your page, so your page is trusted completely:

- Every script on your page can read the visitor's chat session token (kept in memory and in
  `sessionStorage` for that tab) and the panel's contents. This includes analytics and other
  third-party tags.
  - The closed Shadow DOM isolates the widget's styles, not its data.
  - Load only third-party scripts you trust on pages that show the widget.
- A visitor token reaches only that visitor's own conversation. It never reaches other
  conversations, your knowledge base drafts or any dashboard data.
- Anonymous visitors can type any display name. It is never treated as verified.
- The widget has its own abuse limits per visitor, network and workspace. Under a flood of
  anonymous sessions, it slows down new anonymous chats while signed-in visitors continue.
  AI triage for anonymous conversations waits until an agent opens the ticket.

## 5. AI answers (optional)

When a workspace turns on AI answers (Settings > Chat widget, off by default), the AI assistant
answers first, only from your published, public help articles, and hands the chat to your team
whenever it cannot answer with every sentence backed by an article, or when the visitor asks for a
person (ADR-0019).

- The AI label cannot be removed: every AI message has an `AI` chip, the header shows
  `{assistant name} (AI)`, and the first AI answer is preceded by a disclosure line. These are
  rendered by the widget, not by the model.
- A "Talk to a person" button is always shown while the AI answers.
- Visitor messages are sent to the AI provider in real time, with personal data masked first.
  Mention AI-assisted chat in your site's privacy notice.
- After a handover, anonymous visitors may leave an email for follow-up. It is stored unverified,
  shown to your team and never emailed automatically.
