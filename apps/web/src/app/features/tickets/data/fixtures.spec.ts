import { type Message, type Ticket } from '@resolve/shared';

/** Test data builders shared by the ticket specs (no tests of its own). */
let n = 0;
const hex = (i: number): string => i.toString(16).padStart(24, '0');

export function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  n++;
  const at = overrides.updatedAt ?? '2026-11-30T10:00:00.000Z';
  // Loose on purpose: fits contract versions that add fields (built before the cast).
  const ticket = {
    id: hex(n),
    number: n,
    subject: `Ticket ${n}`,
    status: 'open',
    priority: 'normal',
    category: null,
    sentiment: null,
    aiStatus: null,
    channel: 'email',
    customer: { id: hex(1000 + n), email: `c${n}@example.com`, name: null },
    assigneeId: null,
    tags: [],
    sla: {
      firstResponseDueAt: null,
      resolutionDueAt: null,
      firstResponseBreachedAt: null,
      resolutionBreachedAt: null,
      nextDueAt: null,
      breached: false,
    },
    firstResponseAt: null,
    resolvedAt: null,
    closedAt: null,
    lastMessageAt: at,
    counts: { inbound: 1, outbound: 0, notes: 0, ai: 0 },
    slaStartedAt: '2026-11-30T09:00:00.000Z',
    aiChat: null,
    mergedIntoId: null,
    possibleDuplicateOfId: null,
    unverifiedSender: false,
    createdAt: '2026-11-30T09:00:00.000Z',
    updatedAt: at,
  };
  return { ...ticket, ...overrides } as Ticket;
}

export function makeMessage(overrides: Partial<Message> = {}): Message {
  n++;
  return {
    id: hex(5000 + n),
    ticketId: hex(1),
    direction: 'in',
    authorType: 'customer',
    authorId: null,
    text: 'Hello',
    html: null,
    email: null,
    attachments: [],
    attachmentsOmitted: 0,
    delivery: null,
    chat: null,
    createdAt: '2026-11-30T10:00:00.000Z',
    ...overrides,
  };
}
