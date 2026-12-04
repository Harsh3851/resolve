# ADR-0023: Showing files, file-only messages and visitor access to their own files

Status: Accepted (04-12-2026). Amends ADR-0022 (decision 4) and ARCHITECTURE 7.11.

## Context

ADR-0022 stored small files and served them to members. Three problems showed up in production:

1. **Broken thumbnails in the dashboard.** Previews are `blob:` URLs the dashboard creates after
   fetching a file with the token, but the production CSP (`deploy/nginx/security-headers.conf`,
   generated into `apps/web/public/_headers`) said `img-src 'self' data:`. Every preview was a
   broken image with its alt text. The Angular dev server sends no CSP, so no test saw it.
2. **Invented captions.** The widget route stored `Attached <file name>` as the text of a file sent
   without a caption, because a message needed non-empty text. Both sides then showed a sentence
   nobody wrote, and the AI, search, webhooks and previews treated it as the visitor's words.
3. **Visitors could not open files.** The widget showed "Attachment: name (size)" with no way to
   open it, and had no route to read a file at all.

## Decision

1. **`img-src 'self' data: blob:`** in the dashboard CSP; no remote image origins. The header
   check (`scripts/check-headers.mjs`, part of `npm run lint`) fails without `blob:` or with a
   remote origin in `img-src`; the production smoke script and the nginx e2e assert it; the agent
   e2e serves the dashboard with the production `_headers` and checks that previews decode
   (`naturalWidth > 0`). With the old CSP that test fails.
2. **A message may be only files.** The message model accepts empty `text` when it has stored
   files, omitted files or sanitised HTML; a text-only message must still have non-blank text
   (400 from the widget, a validation error from the model). Mail with files and no body keeps
   `''` instead of `(empty message)`. One-line consumers use shared helpers
   (`packages/shared/src/api/attachment-text.ts`): `messagePreview` gives "📎 N attachment(s)"
   for previews (realtime, webhooks, lists), and the AI sees `[Sent a file: name]` /
   `[Sent N files: ...]` (`modules/ai/message-text.ts`) for triage, drafts and chat context; a
   widget ticket opened by a file takes the file name as its subject. Older messages that hold
   exactly `Attached <name>` with that one file are shown without the text
   (`displayMessageText`); the stored text is not rewritten.
3. **Visitors read the files of their own conversation.**
   `GET /api/v1/widget/messages/:messageId/attachments/:attachmentId?disposition=inline|attachment`
   (contract `getWidgetAttachment`) needs the visitor token and an allowed origin, and serves a
   file only when the message is public (`in` or `out`, never an internal note) and on the
   visitor's own live widget ticket in that workspace, and the file is stored and listed on it;
   anything else is 404 (400 for malformed ids, 401 without a valid token, 403 for another origin).
   It is rate limited per visitor (120 reads per 10 minutes), per client prefix (300 per 10
   minutes) and per workspace (20 000 a day), and answers with the same headers as the member
   route (`sendStoredFile`: nosniff, `sandbox; default-src 'none'`, `private, no-store`, CORP
   `same-origin`, inline only for raster images). Agent files on public replies are served the
   same way once agents can attach files (they cannot yet; ADR-0022).
4. **Display.** Dashboard: thumbnail cards (real aspect ratio within 240 x 180) that open a
   MatDialog viewer (focus trap, Esc, close, fit or actual size, download) and file cards for
   other files; a preview that cannot be fetched or decoded becomes a file card. Widget: the same
   idea inside the shadow root, with thumbnails fetched with the token and shown through `blob:`
   URLs that are revoked when the conversation is cleared, a viewer over the panel (modal, focus
   trapped, Esc closes the viewer and not the chat), chips with download for PDFs, and a picked
   file staged above the composer (thumbnail, name, size, remove) until Send.
5. **Host pages.** The widget needs `img-src blob:` on the host page to show previews
   (docs/widget-embed.md). Without it every file is still listed as a chip that downloads.

## Consequences

- Downloads in both apps are blob links, so a file never opens as a page of either origin.
- The widget bundle grows by about 3 KB gzip (18.9 KB of the 50 KB budget). The shared helpers
  and file-name rules live in a zod-free module so the widget does not bundle zod.
- Visitor reads add rate-limit counters; a visitor re-opening a long thread fetches each image
  once per page view (no caching: `no-store`).
- Agents attaching files to replies stays out of scope; the widget already renders files on
  agent messages, so that feature needs no widget change.
