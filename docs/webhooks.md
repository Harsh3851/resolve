# Outbound webhooks: receiver guide

Resolve sends workspace events to the HTTPS endpoints an admin configures under Settings >
Webhooks (ADR-0013, ARCHITECTURE 7.2). This page is what a receiver needs.

## Events

| Event              | When                                                                |
| ------------------ | ------------------------------------------------------------------- |
| `ticket.created`   | A ticket was opened (email, widget, API or an agent).               |
| `ticket.updated`   | Status, priority, assignee, tags, subject or category changed.      |
| `ticket.resolved`  | The ticket's status became `resolved` (sent with `ticket.updated`). |
| `ticket.replied`   | An agent (or an approved AI draft) replied to the customer.         |
| `ticket.deleted`   | An owner or admin deleted the ticket or marked it as spam.          |
| `ticket.restored`  | A deleted ticket was restored from the trash (same id as before).   |
| `message.received` | The customer wrote (inbound email or widget message).               |
| `sla.breached`     | A first-response or resolution target passed.                       |
| `draft.approved`   | An AI draft was approved and sent.                                  |
| `csat.received`    | The customer rated the ticket through the satisfaction link.        |
| `webhook.ping`     | Only from the "Send test" button.                                   |

Body (JSON, at most 64 KB):

```json
{
  "id": "evt_...",
  "type": "ticket.created",
  "createdAt": "2026-11-30T10:00:00.000Z",
  "workspaceId": "01J...",
  "data": { "ticket": { "id": "...", "number": 42, "...": "..." } }
}
```

`ticket.deleted` carries ids and labels only, never ticket content (it may be an erasure
request): `{ "ticketId": "...", "number": 42, "reason": "deleted" | "spam", "deletedAt": "..." }`.
A deleted ticket can be restored for 30 days; after that it is erased. Delete your own copy of the
ticket's data when you receive this event if you hold it only for support purposes.

`ticket.restored` is sent when a deleted ticket comes back. It carries the ticket as it is again,
with the same id as before (`{ "ticket": { "id": "...", "number": 42, "...": "..." } }`), so a
receiver that deleted its copy on `ticket.deleted` can recreate it and fetch the messages through
the API. A widget visitor who has not started another conversation since the delete gets the
thread back; one who has keeps the new conversation, and the restored ticket stays with the
agents only. Replies that were still queued when the ticket was deleted are sent after the restore.

Messages in `data` are compact (a 280-character preview, never the full body); fetch the ticket
or message through the API (`getTicketMessage`) with an API key when you need the content.

## Headers

| Header                       | Meaning                                                                   |
| ---------------------------- | ------------------------------------------------------------------------- |
| `X-Resolve-Event-Id`         | Stable event id: the same event always has the same id. **Dedupe on it.** |
| `X-Resolve-Event-Type`       | The event type.                                                           |
| `X-Resolve-Delivery-Id`      | The delivery (one per event and endpoint).                                |
| `X-Resolve-Delivery-Attempt` | 1 on the first attempt; grows with retries and manual redeliveries.       |
| `X-Resolve-Signature`        | `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>`        |

After a secret rotation the signature carries two `v1=` values (new secret first) for 24 hours,
so you can deploy the new secret without dropping events. Accept the request if any `v1`
matches.

## Verifying a request (reference verifier)

Verify against the **raw body bytes** (before any JSON parsing), reject timestamps older than 5
minutes (replay protection), compare in constant time, then dedupe by event id. This is the same
code the API's tests run (`apps/api/src/modules/webhooks/signing.ts`):

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyResolveWebhook(
  secret: string, // whsec_... from the endpoint's creation or rotation
  header: string | undefined, // X-Resolve-Signature
  rawBody: string, // the exact bytes received, as UTF-8
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): boolean {
  if (!header) return false;
  let t: number | null = null;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && v && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1' && v && /^[a-f0-9]{64}$/.test(v)) sigs.push(v);
  }
  if (t === null || sigs.length === 0) return false;
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false; // stale: possible replay
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return sigs.some((s) => timingSafeEqual(Buffer.from(s, 'hex'), expected));
}
```

Express example: `app.post('/hooks/resolve', express.raw({ type: 'application/json' }), (req,
res) => verifyResolveWebhook(secret, req.get('x-resolve-signature'), req.body.toString('utf8'))
? res.sendStatus(204) : res.sendStatus(400))`.

## Delivery, retries and auto-disable

- Answer with any 2xx within 10 seconds. Redirects are not followed; response bodies beyond
  64 KB are not read.
- 408, 429, 5xx, timeouts and network errors are retried with exponential backoff and equal
  jitter (`cap = min(6 h, 30 s * 2^n)`, `delay = cap/2 + random(0, cap/2)`), honouring
  `Retry-After`, for 14 attempts in total (roughly 16 to 32 hours). After that the delivery is
  dead; admins can redeliver it from the log.
- Other 4xx are not retried. **410 Gone disables the endpoint** at once.
- 20 consecutive dead deliveries disable the endpoint; the workspace owners get an email and an
  audit entry is written. Re-enabling resets the count.
- Delivery is at least once: the same event can arrive more than once (retries, manual
  redelivery). Use `X-Resolve-Event-Id` to process each event once.
- One endpoint has at most 2 requests in flight, and a workspace at most 300 attempts a minute,
  so a slow receiver delays only itself.

## Endpoint rules

HTTPS only (plain HTTP is accepted only outside production), no credentials in the URL, and the
host must resolve only to public addresses: loopback, private (RFC 1918), link-local and cloud
metadata (169.254.169.254), CGNAT, multicast, IPv6 ULA/link-local, NAT64, 6to4 and the other
IANA special-purpose ranges are refused, at configuration time and again on every request (the
connection is pinned to the checked address). At most 10 endpoints per workspace.
