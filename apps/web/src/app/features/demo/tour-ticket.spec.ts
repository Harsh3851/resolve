import type { AiDraft, AiTriage, TicketAiResponse } from '@resolve/shared';
import { makeTicket } from '../tickets/data/fixtures.spec';
import { TOUR_TICKET_LOOKUPS, findTourTicket, showsTriageAndDraft } from './tour-ticket';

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
