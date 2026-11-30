import {
  TICKET_CHANNELS,
  TICKET_PRIORITIES,
  TICKET_SORTS,
  TICKET_STATUSES,
  type Ticket,
  type TicketChannel,
  type TicketPriority,
  type TicketStatus,
} from '@resolve/shared';

export type TicketSort = (typeof TICKET_SORTS)[number];
export type SortOrder = 'asc' | 'desc';
/** `me`, `none` (unassigned) or a member id. */
export type AssigneeFilter = string | null;

/** Everything the inbox can filter on; maps 1:1 onto the `listTickets` query. */
export interface TicketFilter {
  /** Empty means any status. */
  readonly statuses: readonly TicketStatus[];
  readonly priorities: readonly TicketPriority[];
  readonly assignee: AssigneeFilter;
  readonly tag: string | null;
  readonly channel: TicketChannel | null;
  /** SLA state: breached, or not breached. */
  readonly sla: 'breached' | 'ok' | null;
  readonly q: string;
  readonly sort: TicketSort;
  readonly order: SortOrder;
}

export const DEFAULT_STATUSES: readonly TicketStatus[] = ['open', 'pending'];

export const BASE_FILTER: TicketFilter = {
  statuses: [],
  priorities: [],
  assignee: null,
  tag: null,
  channel: null,
  sla: null,
  q: '',
  sort: 'lastMessageAt',
  order: 'desc',
};

/** The inbox with no query parameters: work that still needs someone. */
export const DEFAULT_FILTER: TicketFilter = { ...BASE_FILTER, statuses: DEFAULT_STATUSES };

export interface TicketView {
  readonly id: string;
  readonly name: string;
  readonly filter: TicketFilter;
  /** Built-in views cannot be renamed or deleted. */
  readonly builtIn: boolean;
  /** Server views: `shared` ones are visible to every member. */
  readonly shared?: boolean;
  /** The caller may delete it (own personal views; shared ones for admins). */
  readonly deletable?: boolean;
  /** Matching tickets from `/ticket-counts`, when the server counts this view. */
  readonly count?: number;
}

export const BUILT_IN_VIEWS: readonly TicketView[] = [
  { id: 'open', name: 'Open', filter: DEFAULT_FILTER, builtIn: true },
  {
    id: 'mine',
    name: 'Assigned to me',
    filter: { ...DEFAULT_FILTER, assignee: 'me' },
    builtIn: true,
  },
  {
    id: 'unassigned',
    name: 'Unassigned',
    // Open + pending, like the server's `unassigned` badge count.
    filter: { ...DEFAULT_FILTER, assignee: 'none' },
    builtIn: true,
  },
  {
    id: 'breached',
    name: 'SLA breached',
    filter: { ...DEFAULT_FILTER, sla: 'breached' },
    builtIn: true,
  },
  { id: 'all', name: 'All tickets', filter: BASE_FILTER, builtIn: true },
];

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const TAG = /^[\p{L}\p{N}][\p{L}\p{N} _:-]{0,39}$/u;

const pick = <T extends string>(values: readonly T[], raw: string | null | undefined): T | null =>
  raw && (values as readonly string[]).includes(raw) ? (raw as T) : null;

const pickList = <T extends string>(values: readonly T[], raw: string | null | undefined): T[] =>
  (raw ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v): v is T => (values as readonly string[]).includes(v))
    .filter((v, i, all) => all.indexOf(v) === i);

/** Ordered like the shared enums, so equal filters serialise identically. */
const ordered = <T extends string>(values: readonly T[], selected: readonly T[]): T[] =>
  values.filter((v) => selected.includes(v));

export function normaliseTag(raw: string): string | null {
  const tag = raw.trim().toLowerCase();
  return TAG.test(tag) ? tag : null;
}

/**
 * URL query parameters -> filter. Anything unknown or malformed is dropped (links are user
 * input). No `status` means the default open + pending view; `status=all` means any status.
 */
export function filterFromParams(params: Readonly<Record<string, string | null>>): TicketFilter {
  const status = params['status'];
  const assignee = params['assignee'] ?? null;
  const sort = pick(TICKET_SORTS, params['sort']) ?? 'lastMessageAt';
  return {
    statuses:
      status === undefined || status === null
        ? DEFAULT_STATUSES
        : status === 'all'
          ? []
          : ordered(TICKET_STATUSES, pickList(TICKET_STATUSES, status)),
    priorities: ordered(TICKET_PRIORITIES, pickList(TICKET_PRIORITIES, params['priority'])),
    assignee:
      assignee === 'me' || assignee === 'none' || (assignee && ULID.test(assignee))
        ? assignee
        : null,
    tag: params['tag'] ? normaliseTag(params['tag']) : null,
    channel: pick(TICKET_CHANNELS, params['channel']),
    sla: params['sla'] === 'breached' || params['sla'] === 'ok' ? params['sla'] : null,
    q: (params['q'] ?? '').trim().slice(0, 200),
    sort,
    order: params['order'] === 'asc' ? 'asc' : 'desc',
  };
}

/** Filter -> URL query parameters (only what differs from the default view). */
export function filterToParams(filter: TicketFilter): Record<string, string | null> {
  const sameStatuses = sameList(filter.statuses, DEFAULT_STATUSES);
  return {
    status: sameStatuses
      ? null
      : filter.statuses.length === 0
        ? 'all'
        : ordered(TICKET_STATUSES, filter.statuses).join(','),
    priority: filter.priorities.length
      ? ordered(TICKET_PRIORITIES, filter.priorities).join(',')
      : null,
    assignee: filter.assignee,
    tag: filter.tag,
    channel: filter.channel,
    sla: filter.sla,
    q: filter.q || null,
    sort: filter.sort === 'lastMessageAt' ? null : filter.sort,
    order: filter.order === 'desc' ? null : filter.order,
  };
}

/**
 * Saved view filters (stored as `listTickets` query values) -> filter. No `status` there means
 * any status; `breached` maps back onto the SLA filter.
 */
export function filterFromQuery(query: Readonly<Record<string, string>>): TicketFilter {
  const { status, breached, ...rest } = query;
  return filterFromParams({
    ...rest,
    status: status ?? 'all',
    sla: breached === 'true' ? 'breached' : breached === 'false' ? 'ok' : null,
  });
}

/** Badge counts for the built-in views the server counts exactly. */
export function builtInViewCount(
  id: string,
  counts: { status: { open: number; pending: number }; mine: number; unassigned: number },
): number | undefined {
  switch (id) {
    case 'open':
      return counts.status.open + counts.status.pending;
    case 'mine':
      return counts.mine;
    case 'unassigned':
      return counts.unassigned;
    default:
      return undefined;
  }
}

/** Filter -> `listTickets` query (the cursor and limit are added by the caller). */
export function filterToQuery(filter: TicketFilter): Record<string, string> {
  const query: Record<string, string> = { sort: filter.sort, order: filter.order };
  if (filter.statuses.length) query['status'] = ordered(TICKET_STATUSES, filter.statuses).join(',');
  if (filter.priorities.length)
    query['priority'] = ordered(TICKET_PRIORITIES, filter.priorities).join(',');
  if (filter.assignee) query['assignee'] = filter.assignee;
  if (filter.tag) query['tag'] = filter.tag;
  if (filter.channel) query['channel'] = filter.channel;
  if (filter.sla) query['breached'] = filter.sla === 'breached' ? 'true' : 'false';
  if (filter.q) query['q'] = filter.q;
  return query;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v) => b.includes(v));
}

export function sameFilter(a: TicketFilter, b: TicketFilter): boolean {
  return (
    sameList(a.statuses, b.statuses) &&
    sameList(a.priorities, b.priorities) &&
    a.assignee === b.assignee &&
    a.tag === b.tag &&
    a.channel === b.channel &&
    a.sla === b.sla &&
    a.q === b.q &&
    a.sort === b.sort &&
    a.order === b.order
  );
}

/** Filters beyond the status set and search, for the "Filters (n)" count. */
export function activeFilterCount(filter: TicketFilter): number {
  return (
    (filter.priorities.length ? 1 : 0) +
    (filter.assignee ? 1 : 0) +
    (filter.tag ? 1 : 0) +
    (filter.channel ? 1 : 0) +
    (filter.sla ? 1 : 0)
  );
}

/**
 * Client-side mirror of the server filter, used to decide whether a live event belongs in
 * the loaded list. Search is approximated (number, or a substring of subject or customer):
 * the server's full-text match is authoritative on the next fetch.
 */
export function matchesFilter(ticket: Ticket, filter: TicketFilter, meId: string | null): boolean {
  if (filter.statuses.length && !filter.statuses.includes(ticket.status)) return false;
  if (filter.priorities.length && !filter.priorities.includes(ticket.priority)) return false;
  if (filter.assignee === 'me' && (meId === null || ticket.assigneeId !== meId)) return false;
  if (filter.assignee === 'none' && ticket.assigneeId !== null) return false;
  if (
    filter.assignee &&
    filter.assignee !== 'me' &&
    filter.assignee !== 'none' &&
    ticket.assigneeId !== filter.assignee
  )
    return false;
  if (filter.tag && !ticket.tags.includes(filter.tag)) return false;
  if (filter.channel && ticket.channel !== filter.channel) return false;
  if (filter.sla === 'breached' && !ticket.sla.breached) return false;
  if (filter.sla === 'ok' && ticket.sla.breached) return false;
  if (filter.sort === 'slaDueAt' && ticket.sla.nextDueAt === null) return false;
  if (filter.q) {
    const q = filter.q.toLowerCase();
    const number = /^#?(\d+)$/.exec(q);
    if (number) return ticket.number === Number(number[1]);
    const haystack = [ticket.subject, ticket.customer.email, ticket.customer.name ?? '']
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

function sortValue(ticket: Ticket, sort: TicketSort): number {
  switch (sort) {
    case 'number':
      return ticket.number;
    case 'createdAt':
      return Date.parse(ticket.createdAt);
    case 'slaDueAt':
      return ticket.sla.nextDueAt ? Date.parse(ticket.sla.nextDueAt) : Number.POSITIVE_INFINITY;
    case 'lastMessageAt':
      return Date.parse(ticket.lastMessageAt);
  }
}

/** Comparator matching the server order (ties broken by id, like the cursor). */
export function ticketComparator(sort: TicketSort, order: SortOrder) {
  const dir = order === 'asc' ? 1 : -1;
  return (a: Ticket, b: Ticket): number => {
    const diff = sortValue(a, sort) - sortValue(b, sort);
    if (diff !== 0) return diff * dir;
    return a.id < b.id ? -dir : a.id > b.id ? dir : 0;
  };
}
