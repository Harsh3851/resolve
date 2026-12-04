# ADR-0024: Notification centre: a per-member feed on the outbox, one realtime hub per tab

Status: Accepted (04-12-2026). Amends ADR-0008 (realtime) and ARCHITECTURE 7.4 (live updates on
the client).

## Context

The agent app gave no sign of new work outside the inbox and ticket pages: an agent on Analytics,
Knowledge or Settings never learned that a ticket arrived, a customer replied, the AI handed a
chat over, a teammate assigned them a ticket, or an SLA was breached. The design follows ThinkLMS
Help & Support: a header bell with a dropdown, a red dot on the nav item that pulses on arrival,
an "N new" toast with an Open action, and visibility-aware polling with a primed baseline so a
reload never re-announces. Resolve already has server-sent events (ADR-0008), so events come first
and polling is only the fallback.

Two constraints shaped the design: the browser keeps only one event stream per tab worth having
(streams are capped at 5 per user, `SSE_MAX_PER_USER`), and request handlers must not fan out
work to every member synchronously.

## Decision

1. **A per-member feed in Mongo** (`notifications`): workspace-scoped, one document per recipient
   with `userId`, `type` (`ticket_created`, `customer_reply`, `ai_handover`, `ticket_assigned`,
   `sla_breached`), `ticketId`, ticket number, a clipped subject (120) and snippet (160, never a
   whole body), an actor label, `createdAt` and `readAt`. Indexes: unique
   `(workspaceId, userId, sourceKey)` for idempotency, `(workspaceId, userId, _id desc)` for paging,
   `(workspaceId, userId, readAt)` for unread counts, `(workspaceId, ticketId, userId)` for "mark a
   ticket read", and a 30-day TTL on `createdAt`. Each member keeps at most the newest 200.
2. **Fan-out off the request path.** An outbox job hook turns committed ticket events into one
   `notifications.fanout` job each, in the same transaction (key `ntf:<workspace>:<seq>`, so a
   retry never duplicates). The job re-reads the ticket and decides recipients:
   - new ticket: every member with `tickets.read` (not while the AI assistant is still answering);
   - customer reply: the assignee, or everyone when unassigned (not while the AI holds the chat);
   - AI handover: everyone (not for a teammate taking over);
   - assigned to you: the new assignee, only when someone else assigned it and it is still theirs;
   - SLA breach: the assignee, or everyone.
     The actor is never notified. Recipients are capped at 500 per event.
3. **Recipient-scoped events on the existing stream.** The job emits `notification.created` with
   the recipient list into the workspace event log; marking read emits `notification.read`
   (scope one, ticket or all, with the new unread count). The hub projects both per subscriber:
   a member receives only their own item, and the recipient list never leaves the server. Replay
   with `Last-Event-ID` applies the same filter, so seq and replay stay shared with every other
   event and no second stream is needed.
4. **REST**: `GET /notifications` (cursor `before`, `limit` 1..50, unread count, `nextBefore`),
   `POST /notifications/:id/read`, `POST /notifications/read-all`,
   `POST /notifications/tickets/:ticketId/read`. Members only (`tickets.read`), per-member limits
   (60 reads and 120 marks a minute) on top of the usual principal and workspace limits; marking
   read is allowed in a demo and spends no demo write budget. Feeds are deleted with the member
   (removal, leaving, account deletion), the ticket (purge) and the workspace (purge, demo purge).
5. **One realtime hub per tab (web).** `WorkspaceEvents` moves to `core/realtime` and the shell
   `activate`s the active workspace: the stream stays open while signed in, pages, the inbox
   counts and the notification centre share it, and a workspace switch or sign-out retires the old
   stream at once instead of letting it linger. A hub is the right shape here: a second always-on
   stream would double connections against the per-user cap. A sixth tab gets 503 + `Retry-After`
   from the cap and keeps working on the polling fallback below.
6. **The notification centre (web)**, a root service started by the shell:
   - The first load primes a baseline and raises a browser-wide "announced up to" mark per member
     and workspace (`rs.notifications.<user>.<workspace>.announced` in localStorage). An item is
     announced only when it is newer than the mark, by the first tab that moves the mark past it;
     a background tab waits 2 s longer so a visible tab wins. Reloads, other tabs and replays never
     re-toast.
   - Arrivals within 1.2 s share one toast ("3 new tickets", Open shows the list); the toast region
     is polite for screen readers. The ticket on screen is marked read instead of announced, and
     opening any ticket marks its notifications read.
   - The bell (99+ badge) opens a CDK overlay dialog with focus trap and return, arrow/Home/End
     navigation, Esc and outside click, and a full-width sheet below 48rem. The Inbox gets a red
     count that pulses three times (1.8 s) only on a real arrival, never with reduced motion. While
     the tab is hidden the title reads "(N) Page · Resolve".
   - Polling only while the stream is down (30 s visible, 120 s hidden, at once on becoming
     visible) and a 5-minute reconcile while it is live; a `reset` reconciles immediately.
   - Opt-in per member and browser (Settings > Preferences > Notifications, both off by default):
     a Web Audio chime with a 10 s cooldown, and desktop notifications for background tabs whose
     permission is asked only from that switch; clicking one focuses the tab and opens the ticket.
     There are no server-side preferences, so these live in localStorage (failures fall back to
     off).

## Consequences

- Every signed-in tab holds a stream, not only the inbox and ticket pages. With the cap of 5 per
  user, a person with many tabs relies on polling in the extra ones; the API sees at most one feed
  read every 30 s from each of them.
- The event log carries notification events (small: at most 100 recipients per event, one event
  per chunk), so replay windows fill slightly faster on busy workspaces.
- The AI handover toast on other pages now comes from the feed; the ticket page keeps its own
  in-place notice for the chat on screen.
- Toasts and badges depend on the feed write (one job hop, usually well under a second); the
  inbox list itself still updates straight from the ticket events.
