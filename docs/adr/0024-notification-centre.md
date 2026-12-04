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
   ticket read", and a 30-day TTL on `createdAt`. Each member keeps at most the newest 200: a
   feed is trimmed only once it holds 50 more than that (one covered count, one boundary lookup,
   one `deleteMany`), so a busy member costs a trim every 50 writes, not every write.
2. **Fan-out off the request path.** An outbox job hook turns committed ticket events into one
   `notifications.fanout` job each, in the same transaction (key `ntf:<workspace>:<seq>`, so a
   retry never duplicates; the hook is guarded so a failure to queue is logged, never fatal to
   the ticket write). The jobs run in their own `notify` lane with its own runner slot (ADR-0009
   classes), so a burst of fan-outs never delays mail or other interactive jobs. The job re-reads
   the ticket inside its transaction and decides recipients:
   - new ticket: every member with `tickets.read` (not while the AI assistant is still answering);
   - customer reply: the assignee, or everyone when unassigned (not while the AI holds the chat);
   - AI handover: everyone (not for a teammate taking over);
   - assigned to you: the new assignee, only when someone else assigned it and it is still theirs;
   - SLA breach: the assignee, or everyone.
     The actor is never notified, nor disabled accounts (unverified members are: they sign in
     and work tickets). Recipients are capped at 500 per event, kept in a stated order: the
     assignee, then owners, admins, agents and viewers, each in join order. After the write the
     job re-checks the ticket and each recipient's membership and deletes what it just wrote for
     a ticket purged or a member removed meanwhile, so a racing fan-out never re-creates what an
     erasure removed.
3. **Recipient-scoped events on the existing stream.** The job emits `notification.created` with
   the recipient list into the workspace event log; the hub projects it per subscriber: a member
   receives only their own item, and the recipient list never leaves the server. Replay with
   `Last-Event-ID` applies the same filter, so seq and replay stay shared with every other event
   and no second stream is needed. Marking read is different: `notification.read` (scope one,
   ticket or all, with the new unread count) is published on the system bus, not the log, and
   the hub writes it only to that member's own streams as an unsequenced frame (no `id:`, seq 0;
   held during a replay and sent when the stream goes live). Receipts therefore never take a seq
   or fill another member's replay window; a receipt missed while disconnected is covered by the
   reconcile on reconnect.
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
   stream would double connections against the per-user cap. A tab hidden for 5 minutes releases
   its stream and reconnects with `Last-Event-ID` when shown again, so background tabs do not
   hold the cap. A refused stream (503 at the cap, or 429) is retried no sooner than
   `Retry-After`, then with doubling backoff up to 2 minutes; meanwhile the hub reports
   `polling`, the live indicator says "Refreshing every 30 s", and pages get a reconcile every
   30 s while the tab is visible (none while hidden).
6. **The notification centre (web)**, a root service started by the shell:
   - The first load primes a baseline: everything already in the feed counts as announced. The
     browser-wide record is a list of announced ids per member and workspace
     (`rs.notifications.<user>.<workspace>.announced` in localStorage, newest 400), not a time
     mark, so an item that reaches the feed late (a retried job) is still announced once. The
     first tab to add an id announces it; a background tab waits 2 s longer so a visible tab
     wins. Reloads, other tabs and replays never re-toast.
   - Arrivals within 1.2 s share one toast ("3 new tickets", Open shows the list); the toast region
     is polite for screen readers. The ticket on screen is marked read instead of announced, and
     opening any ticket marks its notifications read, including a deep link or reload straight
     onto it (once the first feed answer is known). Toast and desktop actions are bound to the
     workspace they came from: after a switch a late click does nothing.
   - The bell (99+ badge) opens a CDK overlay dialog with focus trap and return, arrow/Home/End
     navigation, Esc and outside click, and a full-width sheet below 48rem; it closes on
     navigation and when the window crosses that breakpoint. The Inbox gets a red
     count that pulses three times (1.8 s) only on a real arrival, never with reduced motion. While
     the tab is hidden the title reads "(N) Page · Resolve".
   - Polling follows the hub's state: it starts as soon as the stream drops or is refused (every
     30 s visible, 120 s hidden) and stops when it is live again, with one reconcile on getting
     back. While live there is a reconcile every 5 minutes, and one on becoming visible after
     more than 30 s away; a `reset` reconciles immediately. A reconcile drops items the server no
     longer has (and a mark answered 404 drops that item), but keeps live arrivals newer than the
     request, and the unread count adds arrivals the answer predates.
   - Opt-in per member and browser (Settings > Preferences > Notifications, both off by default):
     a Web Audio chime with a 10 s cooldown, and desktop notifications for background tabs whose
     permission is asked only from that switch; clicking one focuses the tab and opens the ticket.
     The audio context starts only inside a gesture (the switch itself, then the first click or
     key press after a reload); until then no chime is queued. Desktop text is neutral by default
     ("New ticket #12": what happened, no customer or message), with a "Show message previews"
     switch for the fuller text. There are no server-side preferences, so these live in
     localStorage (failures fall back to off), and all `rs.notifications.<user>.*` keys are
     cleared on sign-out.

## Consequences

- Every visible signed-in tab holds a stream, not only the inbox and ticket pages; hidden tabs
  let theirs go after 5 minutes. With the cap of 5 per user, a person with many visible tabs
  relies on polling in the extra ones; the API sees at most one feed read every 30 s from each.
- The event log carries `notification.created` (small: at most 100 recipients per event, one
  event per chunk), so replay windows fill slightly faster on busy workspaces. Read receipts are
  off the log and cost nothing there.
- The AI handover toast on other pages now comes from the feed; the ticket page keeps its own
  in-place notice for the chat on screen.
- Toasts and badges depend on the feed write (one job hop, usually well under a second); the
  inbox list itself still updates straight from the ticket events.
