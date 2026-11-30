import { type Ticket } from '@resolve/shared';
import { type TicketFilter, matchesFilter, ticketComparator } from './ticket-filters';

export interface LoadedPage {
  readonly tickets: readonly Ticket[];
  /** More pages exist on the server; anything sorting after the last row belongs to them. */
  readonly nextCursor: string | null;
}

export type UpsertOutcome = 'inserted' | 'updated' | 'removed' | 'ignored';

/** True when `incoming` is not older than `current` (replays and late responses lose). */
export function isNewer(incoming: Ticket, current: Ticket): boolean {
  return Date.parse(incoming.updatedAt) >= Date.parse(current.updatedAt);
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
): { page: LoadedPage; outcome: UpsertOutcome } {
  const index = page.tickets.findIndex((t) => t.id === ticket.id);
  const current = index >= 0 ? page.tickets[index] : undefined;
  if (current && !isNewer(ticket, current)) return { page, outcome: 'ignored' };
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

  settle(id: number): PatchSet {
    return this.with(this.patches.map((p) => (p.id === id ? { ...p, settled: true } : p)));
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
