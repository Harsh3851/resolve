import { type Message, type MessageDelivery, type Ticket } from '@resolve/shared';
import { type TicketFilter, matchesFilter, ticketComparator } from './ticket-filters';

export interface LoadedPage {
  readonly tickets: readonly Ticket[];
  /** More pages exist on the server; anything sorting after the last row belongs to them. */
  readonly nextCursor: string | null;
}

export type UpsertOutcome = 'inserted' | 'updated' | 'removed' | 'ignored';

/**
 * Newer wins: a strictly later `updatedAt`, or the same timestamp when the caller knows the
 * incoming version is ordered later (`tieWins`: a live event whose seq is above the last one
 * applied to this ticket). Replays, late responses and stale refetches lose.
 */
export function isNewer(incoming: Ticket, current: Ticket, tieWins = false): boolean {
  const a = Date.parse(incoming.updatedAt);
  const b = Date.parse(current.updatedAt);
  return a > b || (tieWins && a === b);
}

/**
 * Applies one server version of a ticket (event or response) to the loaded list:
 * replaces it when newer, removes it when it no longer matches the filter, and inserts a new
 * match only where it sorts within the loaded range (later rows arrive with the next page).
 */
export function upsertTicket(
  page: LoadedPage,
  ticket: Ticket,
  filter: TicketFilter,
  meId: string | null,
  tieWins = false,
): { page: LoadedPage; outcome: UpsertOutcome } {
  const index = page.tickets.findIndex((t) => t.id === ticket.id);
  const current = index >= 0 ? page.tickets[index] : undefined;
  if (current && !isNewer(ticket, current, tieWins)) return { page, outcome: 'ignored' };
  const matches = matchesFilter(ticket, filter, meId);
  if (!matches) {
    if (!current) return { page, outcome: 'ignored' };
    return {
      page: { ...page, tickets: page.tickets.filter((t) => t.id !== ticket.id) },
      outcome: 'removed',
    };
  }
  const compare = ticketComparator(filter.sort, filter.order);
  const rest = page.tickets.filter((t) => t.id !== ticket.id);
  const last = rest.at(-1);
  if (!current && page.nextCursor !== null && last && compare(ticket, last) > 0) {
    return { page, outcome: 'ignored' };
  }
  const position = rest.findIndex((t) => compare(ticket, t) < 0);
  const tickets =
    position < 0
      ? [...rest, ticket]
      : [...rest.slice(0, position), ticket, ...rest.slice(position)];
  return { page: { ...page, tickets }, outcome: current ? 'updated' : 'inserted' };
}

/** Appends the next page, skipping rows a live event already inserted. */
export function appendPage(page: LoadedPage, next: LoadedPage): LoadedPage {
  const seen = new Set(page.tickets.map((t) => t.id));
  return {
    tickets: [...page.tickets, ...next.tickets.filter((t) => !seen.has(t.id))],
    nextCursor: next.nextCursor,
  };
}

/**
 * A refetch result merged with what is on screen: a row the screen already has in a newer
 * version keeps that version (the refetch may have started before a live event).
 */
export function mergeRefetch(current: LoadedPage | null, next: LoadedPage): LoadedPage {
  if (!current) return next;
  const known = new Map(current.tickets.map((t) => [t.id, t]));
  return {
    tickets: next.tickets.map((t) => {
      const mine = known.get(t.id);
      return mine && isNewer(mine, t) ? mine : t;
    }),
    nextCursor: next.nextCursor,
  };
}

/** Drops tickets merged away (they are closed and point at the target). */
export function removeTickets(page: LoadedPage, ids: readonly string[]): LoadedPage {
  if (!ids.length) return page;
  return { ...page, tickets: page.tickets.filter((t) => !ids.includes(t.id)) };
}

export type TicketChanges = Partial<Pick<Ticket, 'status' | 'priority' | 'assigneeId' | 'tags'>>;

export interface PendingPatch {
  readonly id: number;
  readonly ticketId: string;
  readonly changes: TicketChanges;
  /** `updatedAt` of the server version the change was made against. */
  readonly baseVersion: string;
  /** The request succeeded; the patch stays until the server version moves past `baseVersion`. */
  readonly settled: boolean;
}

/**
 * Optimistic changes layered over server truth. A patch shows at once; when its request
 * succeeds it stays until a newer server version arrives (event or response), so the row
 * never flickers back to the old value in between. A failed request drops it (revert).
 */
export class PatchSet {
  private nextId = 1;

  constructor(readonly patches: readonly PendingPatch[] = []) {}

  add(ticket: Ticket, changes: TicketChanges): { set: PatchSet; id: number } {
    const id = this.nextId++;
    const patch: PendingPatch = {
      id,
      ticketId: ticket.id,
      changes,
      baseVersion: ticket.updatedAt,
      settled: false,
    };
    return { set: this.with([...this.patches, patch]), id };
  }

  /**
   * The request succeeded. If the server version on screen already moved past the patch's
   * base (the live event beat the HTTP response), the patch is done at once; otherwise it
   * waits for that newer version (`observe`).
   */
  settle(id: number, current?: Ticket): PatchSet {
    const patch = this.patches.find((p) => p.id === id);
    if (!patch) return this;
    if (current && Date.parse(current.updatedAt) > Date.parse(patch.baseVersion)) {
      return this.drop(id);
    }
    return this.with(this.patches.map((p) => (p.id === id ? { ...p, settled: true } : p)));
  }

  /** True while any of these patches still waits for its server version. */
  has(ids: readonly number[]): boolean {
    return this.patches.some((p) => ids.includes(p.id));
  }

  drop(id: number): PatchSet {
    return this.with(this.patches.filter((p) => p.id !== id));
  }

  /** A server version arrived: settled patches made against an older version are done. */
  observe(ticket: Ticket): PatchSet {
    const seen = Date.parse(ticket.updatedAt);
    const kept = this.patches.filter(
      (p) => !(p.ticketId === ticket.id && p.settled && seen > Date.parse(p.baseVersion)),
    );
    return kept.length === this.patches.length ? this : this.with(kept);
  }

  apply(ticket: Ticket): Ticket {
    let result = ticket;
    for (const p of this.patches)
      if (p.ticketId === ticket.id) result = { ...result, ...p.changes };
    return result;
  }

  pendingFor(ticketId: string): boolean {
    return this.patches.some((p) => p.ticketId === ticketId && !p.settled);
  }

  private with(patches: readonly PendingPatch[]): PatchSet {
    const set = new PatchSet(patches);
    set.nextId = this.nextId;
    return set;
  }
}

/**
 * Merges a fetched thread into the one on screen by id. Unchanged messages keep their object
 * identity, so their sanitised HTML is not recomputed (review M1); messages only the screen
 * has (a reply whose response arrived after the fetch started) are kept (review M2).
 */
export function mergeMessages(current: readonly Message[], fetched: readonly Message[]): Message[] {
  const mine = new Map(current.map((m) => [m.id, m]));
  const merged = fetched.map((m) => {
    const known = mine.get(m.id);
    mine.delete(m.id);
    if (!known) return m;
    const same =
      known.delivery?.status === m.delivery?.status &&
      known.delivery?.attempts === m.delivery?.attempts &&
      known.text === m.text;
    return same ? known : m;
  });
  return [...merged, ...mine.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Delivery states of messages as live events reported them, in the order they were heard.
 *
 * A response is a snapshot taken no earlier than its request started, so it can be older than an
 * event heard since. A reply is delivered by the job queue as soon as it commits: its
 * `message.updated` (sent) can reach the page before the response that first brings the message
 * (still queued), or before a single-message fetch that was read just before the delivery was
 * recorded. Showing such a response as it is leaves the reply "Queued" for good, because no
 * further event follows. So a state heard since the request started is kept (`settle`); anything
 * newer than that state still has its own event on the way, and the page converges.
 */
export class DeliveryLog {
  private ticks = 0;
  private readonly heard = new Map<string, { delivery: MessageDelivery; tick: number }>();

  /** Taken before a request starts and passed to `settle` with the messages of its response. */
  mark(): number {
    return this.ticks;
  }

  /** A `message.updated` event, whether or not its message is on screen yet. */
  record(messageId: string, delivery: MessageDelivery): void {
    this.heard.set(messageId, { delivery, tick: ++this.ticks });
  }

  /**
   * The message of a response, with the delivery state heard after `mark` when there is one.
   * Without a mark any state heard counts: right for a message the request itself created.
   */
  settle(message: Message, mark = 0): Message {
    const known = this.heard.get(message.id);
    if (!known || known.tick <= mark || !message.delivery) return message;
    return { ...message, delivery: known.delivery };
  }

  /** Another ticket is being opened: nothing heard so far applies to it. */
  clear(): void {
    this.heard.clear();
  }
}
