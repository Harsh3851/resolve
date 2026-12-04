import type { AiDraft, AiTriage, TicketAiResponse } from '@resolve/shared';
import { makeTicket } from '../tickets/data/fixtures.spec';
import {
  TOUR_TICKET_LOOKUPS,
  findTourTicket,
  showsTriageAndDraft,
  tourTicketLookup,
} from './tour-ticket';

/*
 * The demo tour opens a ticket whose AI panel really shows a triage result and a proposed draft
 * (production QA finding F5: it opened the first row, an untriaged chat with no draft).
 */

const TRIAGE = { category: 'billing', summary: 'Asks about a refund.' } as AiTriage;
const draft = (over: Partial<AiDraft> = {}) =>
  ({
    status: 'proposed',
    noConfidentAnswer: false,
    body: 'Annual plans can be refunded within 14 days [1].',
    ...over,
  }) as AiDraft;

function ai(over: Partial<TicketAiResponse> = {}): TicketAiResponse {
  return {
    aiEnabled: true,
    aiStatus: 'triaged',
    triage: TRIAGE,
    drafts: [draft()],
    actions: [],
    chat: null,
    ...over,
  };
}

describe('showsTriageAndDraft', () => {
  it('needs a triage result and a proposed draft with an answer', () => {
    expect(showsTriageAndDraft(ai())).toBeTrue();
    expect(showsTriageAndDraft(ai({ triage: null }))).toBeFalse();
    expect(showsTriageAndDraft(ai({ drafts: [] }))).toBeFalse();
  });

  it('does not count a draft that was sent, discarded or has no confident answer', () => {
    for (const status of ['approved', 'edited', 'sent', 'discarded'] as const) {
      expect(showsTriageAndDraft(ai({ drafts: [draft({ status })] }))).toBeFalse();
    }
    expect(
      showsTriageAndDraft(ai({ drafts: [draft({ noConfidentAnswer: true, body: '' })] })),
    ).toBeFalse();
    expect(showsTriageAndDraft(ai({ drafts: [draft({ body: '  ' })] }))).toBeFalse();
    // An older discarded draft next to a waiting one still counts.
    expect(
      showsTriageAndDraft(ai({ drafts: [draft({ status: 'discarded' }), draft()] })),
    ).toBeTrue();
  });
});

describe('findTourTicket', () => {
  it('skips the first row when it has no triage and no draft (the production inbox)', async () => {
    const chat = makeTicket({ subject: 'Quick question about my order', channel: 'widget' });
    const triagedOnly = makeTicket({ aiStatus: 'triaged' });
    const drafted = makeTicket({ aiStatus: 'triaged' });
    const later = makeTicket({ aiStatus: 'triaged' });
    const asked: string[] = [];
    const found = await findTourTicket([chat, triagedOnly, drafted, later], (id) => {
      asked.push(id);
      return Promise.resolve(id === triagedOnly.id ? ai({ drafts: [] }) : ai());
    });
    expect(found).toBe(drafted.id);
    // No lookup for the ticket the AI never touched, and none after the match.
    expect(asked).toEqual([triagedOnly.id, drafted.id]);
  });

  it('answers null when no ticket has a draft waiting, without opening the first row', async () => {
    const tickets = [makeTicket(), makeTicket({ aiStatus: 'triaged' })];
    expect(await findTourTicket(tickets, () => Promise.resolve(ai({ drafts: [] })))).toBeNull();
    expect(await findTourTicket([], () => Promise.resolve(ai()))).toBeNull();
  });

  it('skips a ticket whose AI state cannot be read and bounds the lookups', async () => {
    const broken = makeTicket({ aiStatus: 'triaged' });
    const good = makeTicket({ aiStatus: 'triaged' });
    const found = await findTourTicket([broken, good], (id) =>
      id === broken.id ? Promise.reject(new Error('gone')) : Promise.resolve(ai()),
    );
    expect(found).toBe(good.id);

    const many = Array.from({ length: TOUR_TICKET_LOOKUPS + 3 }, () =>
      makeTicket({ aiStatus: 'triaged' }),
    );
    let lookups = 0;
    const none = await findTourTicket(many, () => {
      lookups++;
      return Promise.resolve(ai({ drafts: [] }));
    });
    expect(none).toBeNull();
    expect(lookups).toBe(TOUR_TICKET_LOOKUPS);
  });
});

describe('tourTicketLookup', () => {
  it('a call during a running lookup shares it instead of repeating the requests', async () => {
    const ticket = makeTicket({ aiStatus: 'triaged' });
    let lists = 0;
    let lookups = 0;
    let release: (tickets: (typeof ticket)[]) => void = () => undefined;
    const lookup = tourTicketLookup(
      () => {
        lists += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      () => {
        lookups += 1;
        return Promise.resolve(ai());
      },
    );
    const fromStep = lookup();
    const fromClick = lookup(); // the visitor clicks while the step's lookup is on its way
    expect(fromClick).toBe(fromStep);
    release([ticket]);
    expect(await fromStep).toEqual({ kind: 'found', ticketId: ticket.id });
    expect(await fromClick).toEqual({ kind: 'found', ticketId: ticket.id });
    expect(lists).toBe(1);
    expect(lookups).toBe(1);

    // Nothing is cached: opening the step again looks again.
    const again = lookup();
    release([]);
    expect(await again).toEqual({ kind: 'none' });
    expect(lists).toBe(2);
  });

  it('tells a failed request apart from "no draft is waiting", and can be retried', async () => {
    let fail = true;
    const ticket = makeTicket({ aiStatus: 'triaged' });
    const lookup = tourTicketLookup(
      () => (fail ? Promise.reject(new Error('offline')) : Promise.resolve([ticket])),
      () => Promise.resolve(ai()),
    );
    expect(await lookup()).toEqual({ kind: 'failed' });
    fail = false;
    expect(await lookup()).toEqual({ kind: 'found', ticketId: ticket.id });

    const none = tourTicketLookup(
      () => Promise.resolve([ticket]),
      () => Promise.resolve(ai({ drafts: [] })),
    );
    expect(await none()).toEqual({ kind: 'none' });
  });
});
