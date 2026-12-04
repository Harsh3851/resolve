import type { Ticket, TicketAiResponse } from '@resolve/shared';

/**
 * The ticket the demo tour opens for "Triage and a cited draft". It is chosen from what the
 * workspace holds right now, never by position or id: the newest ticket in the inbox is often a
 * chat nobody has triaged, and the visitor may already have approved a draft.
 */

/** Tickets whose AI state is looked up before giving up (one GET each). */
export const TOUR_TICKET_LOOKUPS = 8;

/** True when the ticket's AI panel shows a triage result and a reply draft waiting for review. */
export function showsTriageAndDraft(ai: TicketAiResponse): boolean {
  return (
    ai.triage !== null &&
    ai.drafts.some((d) => d.status === 'proposed' && !d.noConfidentAnswer && d.body.trim() !== '')
  );
}

/** What a lookup of the tour ticket ended with: `failed` is a request error, not "none". */
export type TourLookup =
  | { readonly kind: 'found'; readonly ticketId: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'failed' };

/**
 * A lookup of the tour ticket that runs once at a time: a call made while one is running gets
 * that run's result instead of repeating its requests (a click on the button during the lookup
 * the step itself started). Nothing is kept afterwards: the next call looks again.
 */
export function tourTicketLookup(
  listTickets: () => Promise<readonly Pick<Ticket, 'id' | 'aiStatus'>[]>,
  loadAi: (ticketId: string) => Promise<TicketAiResponse>,
): () => Promise<TourLookup> {
  let running: Promise<TourLookup> | null = null;
  const run = async (): Promise<TourLookup> => {
    try {
      const ticketId = await findTourTicket(await listTickets(), loadAi);
      return ticketId ? { kind: 'found', ticketId } : { kind: 'none' };
    } catch {
      // The list could not be read (findTourTicket itself skips single failed tickets).
      return { kind: 'failed' };
    } finally {
      running = null;
    }
  };
  return () => (running ??= run());
}

/**
 * The id of the first ticket, in the order given (the inbox order), whose AI panel shows a
 * triage result and a proposed draft; null when none of the first `limit` AI-handled tickets
 * does. Tickets the AI never touched (`aiStatus` null) cost no lookup; a failed lookup is skipped.
 */
export async function findTourTicket(
  tickets: readonly Pick<Ticket, 'id' | 'aiStatus'>[],
  loadAi: (ticketId: string) => Promise<TicketAiResponse>,
  limit = TOUR_TICKET_LOOKUPS,
): Promise<string | null> {
  const candidates = tickets.filter((t) => t.aiStatus !== null).slice(0, limit);
  for (const t of candidates) {
    try {
      if (showsTriageAndDraft(await loadAi(t.id))) return t.id;
    } catch {
      // One unreadable ticket does not end the search.
    }
  }
  return null;
}
