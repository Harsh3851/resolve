# ADR-0022: Attachment content in MongoDB GridFS, small and allowlisted

Status: Accepted (02-12-2026, T4). Amends ARCHITECTURE 7.1 (attachments were metadata only).

## Context

Until now attachments were metadata only (name, size, declared type, SHA-256): agents could see
that a customer sent a screenshot or an invoice but not open it. Customers routinely send both,
so the desk needs the content of small, common files: from inbound email (IMAP and the provider
webhooks) and from the chat widget.

The free production tier has no object storage. Cloudflare R2, S3, Backblaze B2 and similar all
need a payment card on the account even when usage stays inside a free allowance, and the
project's hosting rule is "no card on any account" (ADR-0016). The only durable store available is
MongoDB Atlas M0: 512 MB shared by every tenant, every collection, every index. The platform
storage guard (release security RS-H2) already keeps the cluster below that limit with
per-workspace tier quotas, and the per-owner aggregate quota (release security P1-3) caps what one
account can hold across its workspaces.

## Decision

1. **GridFS on the existing cluster** (bucket `attachments`: `attachments.files` +
   `attachments.chunks`). Each file's metadata carries `workspaceId`, `ticketId`, `messageId`,
   the verified content type, the SHA-256 and the original name; an index leads with
   `metadata.workspaceId`. GridFS goes through the raw driver, so all access lives in
   `infra/storage/attachment-store.ts` and every lookup is by `(metadata.workspaceId, _id)`; the
   module service additionally proves the chain ticket -> message -> attachment before serving.
2. **Small and allowlisted only.** `image/png`, `image/jpeg`, `image/webp` and `application/pdf`,
   at most 2 MB each (exactly 2 MiB included) and 5 stored per message. The type is decided by
   magic bytes, never by the declared Content-Type or the file name, and an image signature followed
   by markup (an HTML or SVG polyglot) is refused; anything else stays metadata-only (as before)
   with a visible note. Names are reduced to their base name without control or bidi characters
   (a U+202E name cannot display reversed), and a stored file is saved under an extension that
   matches its verified type (`receipt.html` holding a PNG downloads as `receipt.png`). Inbound mail is never refused for its attachments: the ticket is created and a
   refused file keeps its metadata plus the reason (`unsupported_type`, `too_large`, `too_many`,
   `quota_exceeded`, `not_stored`). The widget sends one file per message (multipart, optional
   caption) and answers 415 / 413 with the reason, because a person is there to pick another file;
   it is rate limited per visitor (5 files per 10 minutes), per workspace (200 a day) and per
   client prefix (IPv4 address or IPv6 /64: 5 per 10 minutes, 20 and 8 MiB a day across every
   site) on top of the message limits. These allowances are taken before the body is read, and a
   visitor upload holds a slot of the widget's own pool (2 per site, 1 per client, 6 per process),
   never the process-wide pool of members' KB uploads; a body that stalls for 10 s or takes more
   than a minute is answered 408. The live demo stores no file content (`not_stored`; the widget answers 403
   `DEMO_RESTRICTED`), and mail released from the quarantine keeps metadata only (file bytes are
   never copied into the quarantine).
3. **Charged like every other byte, inside a slice of its own.** Files come from anonymous senders
   (visitors, anyone who can mail the support address), so they must not be able to fill a
   workspace. A file's length is first taken from the workspace's attachment budget
   (`attachment_usage`, `STORAGE_ATTACHMENT_PERCENT` of the tier, default 20 %), then reserved
   against the workspace tier and the owner's aggregate quota as attachment bytes: never into the
   last `STORAGE_CORE_RESERVE_PERCENT` (default 10 %) of either, which stays free for messages,
   replies and tickets, and not at all once the platform guard leaves its normal state. Over the
   budget the widget answers 413 `ATTACHMENT_STORAGE_FULL` (text still goes through) and mail keeps
   the file as metadata (`quota_exceeded`); a mail whose files would take the bytes its message
   needs is written again without them. Bytes go back when files are deleted; reconciliation
   rewrites both ledgers from the GridFS lengths.
4. **Served as a download, never as a page of the app.** `GET .../messages/:messageId/attachments/:id`
   needs `tickets.read`, checks tenancy and the ticket/message/file chain (404 otherwise), and answers
   with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`,
   `Content-Security-Policy: sandbox; default-src 'none'` and `Cache-Control: private, no-store`.
   The dashboard fetches it with the bearer token and shows raster images through a `blob:` URL in
   an `<img>` (a PDF or anything else is only ever downloaded). SVG and HTML are never stored, so
   they can never be rendered in the app origin.
5. **Lifecycle.** Files are written before the message transaction (with pre-assigned message and
   ticket ids) and discarded, with their bytes given back, when it does not commit. Deleting a
   ticket keeps its files while it is in the trash (they are not downloadable: the route needs a
   live ticket); purging it (30 days, or "delete permanently now") removes them by the messages
   still on it, chunks included, before the messages themselves. A merge moves the files' ticket
   with their messages in the same transaction, so purging a merged source never touches the
   target's files. A workspace purge removes
   all of its files first. Files whose message never committed (a crash between upload and
   transaction) are swept by the daily retention run: files uploaded between 49 hours and one hour
   ago that their message does not list.
6. **AI-first chats (ADR-0019).** The AI assistant never reads files. A visitor file on a chat
   the AI holds hands it to the team first (reason `attachment_sent`), and a conversation opened
   with a file is a classic human chat. File names are masked for card numbers like message text.

## Consequences

- No new service, account or card; attachments work on the free tier from day one.
- Capacity is the hard limit: with the defaults a verified workspace (25 MiB) holds 5 MiB of
  files (a few dozen screenshots, or two 2 MB PDFs) and an unverified one about 400 KB, which is
  one more reason to verify. That is enough for screenshots and invoices and deliberately useless
  for anything bigger; operators can raise the share per deployment.
- Agents cannot attach files to replies yet (out of scope); outbound mail stays text and HTML.
- GridFS reads hold a connection while streaming; files are small, so this is milliseconds.
- **Revisit** when a paid tier exists: move content to object storage (R2) behind the same
  `AttachmentStore` interface, keep the metadata in `messages`, and migrate by streaming each GridFS
  file across. The download route, headers and authorisation do not change.

## Alternatives considered

- **Object storage (R2/S3/B2)**: the right long-term home, but every provider needs a card.
- **Base64 inside `messages`**: no streaming, 33 % larger, and a 16 MB document limit per message;
  it would also make every thread read pull file bytes.
- **Keep metadata only**: safe, but agents keep asking customers to paste text from screenshots.
