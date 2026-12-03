import { makeTicket } from './fixtures.spec';
import { upsertTicket } from './live-list';
import {
  AI_FILTER_LABELS,
  aiFilterValue,
  BUILT_IN_VIEWS,
  builtInViewCount,
  filterFromQuery,
  BASE_FILTER,
  DEFAULT_FILTER,
  activeFilterCount,
  filterFromParams,
  filterToParams,
  filterToQuery,
  matchesFilter,
  personHasIt,
  sameFilter,
  ticketComparator,
} from './ticket-filters';

const ME = '01JDQZ0000000000000000000A';

describe('ticket filters', () => {
  it('reads no parameters as the default open + pending view', () => {
    expect(sameFilter(filterFromParams({}), DEFAULT_FILTER)).toBeTrue();
    expect(filterToParams(DEFAULT_FILTER)).toEqual(
      jasmine.objectContaining({ status: null, q: null, sort: null }),
    );
  });

  it('round-trips a filter through URL parameters', () => {
    const filter = {
      ...BASE_FILTER,
      statuses: ['resolved', 'open'] as const,
      priorities: ['urgent'] as const,
      assignee: 'me',
      tag: 'billing',
      channel: 'email' as const,
      sla: 'breached' as const,
      q: 'refund',
      sort: 'slaDueAt' as const,
      order: 'asc' as const,
    };
    const params = filterToParams(filter);
    expect(params['status']).toBe('open,resolved');
    expect(sameFilter(filterFromParams(params), filter)).toBeTrue();
  });

  it('uses status=all for any status', () => {
    expect(filterToParams(BASE_FILTER)['status']).toBe('all');
    expect(filterFromParams({ status: 'all' }).statuses).toEqual([]);
  });

  it('drops malformed values from links', () => {
    const f = filterFromParams({
      status: 'open,bogus,open',
      priority: 'nope',
      assignee: 'not-a-ulid',
      tag: '!!',
      channel: 'fax',
      sla: 'maybe',
      sort: 'random',
      order: 'sideways',
    });
    expect(f.statuses).toEqual(['open']);
    expect(f.priorities).toEqual([]);
    expect(f.assignee).toBeNull();
    expect(f.tag).toBeNull();
    expect(f.channel).toBeNull();
    expect(f.sla).toBeNull();
    expect(f.sort).toBe('lastMessageAt');
    expect(f.order).toBe('desc');
  });

  it('maps to the listTickets query', () => {
    expect(filterToQuery({ ...DEFAULT_FILTER, sla: 'ok', assignee: 'none', q: '#42' })).toEqual({
      sort: 'lastMessageAt',
      order: 'desc',
      status: 'open,pending',
      assignee: 'none',
      breached: 'false',
      q: '#42',
    });
  });

  it('counts filters beyond status and search', () => {
    expect(activeFilterCount(DEFAULT_FILTER)).toBe(0);
    expect(activeFilterCount({ ...DEFAULT_FILTER, tag: 'x', sla: 'breached' })).toBe(2);
  });

  describe('matchesFilter (live events)', () => {
    it('checks status, assignee and SLA', () => {
      const mine = makeTicket({ assigneeId: ME });
      expect(matchesFilter(mine, { ...DEFAULT_FILTER, assignee: 'me' }, ME)).toBeTrue();
      expect(matchesFilter(mine, { ...DEFAULT_FILTER, assignee: 'none' }, ME)).toBeFalse();
      expect(matchesFilter(makeTicket({ status: 'resolved' }), DEFAULT_FILTER, ME)).toBeFalse();
      expect(matchesFilter(mine, { ...DEFAULT_FILTER, sla: 'breached' }, ME)).toBeFalse();
    });

    it('matches a number search exactly and text searches loosely', () => {
      const t = makeTicket({ number: 42, subject: 'Refund please' });
      expect(matchesFilter(t, { ...BASE_FILTER, q: '#42' }, ME)).toBeTrue();
      expect(matchesFilter(t, { ...BASE_FILTER, q: '4' }, ME)).toBeFalse();
      expect(matchesFilter(t, { ...BASE_FILTER, q: 'refund' }, ME)).toBeTrue();
      expect(matchesFilter(t, { ...BASE_FILTER, q: 'invoice' }, ME)).toBeFalse();
    });
  });

  it('orders like the server, ties broken by id', () => {
    const a = makeTicket({ lastMessageAt: '2026-11-30T10:00:00.000Z' });
    const b = makeTicket({ lastMessageAt: '2026-11-30T11:00:00.000Z' });
    const c = makeTicket({ lastMessageAt: '2026-11-30T11:00:00.000Z' });
    const sorted = [a, c, b].sort(ticketComparator('lastMessageAt', 'desc'));
    expect(sorted.map((t) => t.id)).toEqual([c.id, b.id, a.id]);
  });

  it('reads saved view filters stored as listTickets query values', () => {
    const filter = {
      ...DEFAULT_FILTER,
      statuses: ['open'],
      assignee: 'me',
      sla: 'breached',
      sort: 'slaDueAt',
      order: 'asc',
    } as const;
    expect(sameFilter(filterFromQuery(filterToQuery(filter)), filter)).toBeTrue();
    // No status in a stored view means any status (unlike the URL, where it means the default).
    expect(filterFromQuery({ sort: 'lastMessageAt', order: 'desc' }).statuses).toEqual([]);
    expect(filterFromQuery({ breached: 'false' }).sla).toBe('ok');
  });

  it('badges only the built-in views the server counts exactly', () => {
    const counts = {
      status: { open: 3, pending: 2 },
      mine: 1,
      unassigned: 4,
      ai: { active: 2, handedOver: 1 },
    };
    const byId = Object.fromEntries(
      BUILT_IN_VIEWS.map((v) => [v.id, builtInViewCount(v.id, counts)]),
    );
    expect(byId).toEqual({
      open: 5,
      mine: 1,
      unassigned: 4,
      breached: undefined,
      all: undefined,
      'ai-handovers': 1,
      'ai-active': 2,
    });
    // The Unassigned view matches the server's open + pending count.
    const unassigned = BUILT_IN_VIEWS.find((v) => v.id === 'unassigned');
    expect(unassigned?.filter.statuses).toEqual(['open', 'pending']);
  });

  describe('AI-first chats (ADR-0019)', () => {
    const chat = (state: 'ai_active' | 'ai_resolved' | 'handed_over') =>
      makeTicket({
        channel: 'widget',
        aiChat: {
          state,
          turns: 1,
          handoverReason: state === 'handed_over' ? 'customer_requested' : null,
          handoverAt: state === 'handed_over' ? '2026-12-01T10:00:00.000Z' : null,
          resolvedBy: state === 'ai_resolved' ? 'visitor_confirmed' : null,
        },
      });

    it('maps the ticket state onto the ai filter values', () => {
      expect(aiFilterValue(chat('ai_active'))).toBe('active');
      expect(aiFilterValue(chat('handed_over'))).toBe('handed_over');
      expect(aiFilterValue(chat('ai_resolved'))).toBe('resolved');
      expect(aiFilterValue(makeTicket())).toBe('none');
      expect(Object.keys(AI_FILTER_LABELS)).toEqual(['active', 'handed_over', 'resolved', 'none']);
    });

    it('hides chats the AI is still answering from lists without an ai filter, like the server', () => {
      expect(matchesFilter(chat('ai_active'), DEFAULT_FILTER, ME)).toBeFalse();
      expect(matchesFilter(chat('ai_active'), BASE_FILTER, ME)).toBeFalse();
      expect(matchesFilter(chat('handed_over'), DEFAULT_FILTER, ME)).toBeTrue();
      expect(matchesFilter(makeTicket(), DEFAULT_FILTER, ME)).toBeTrue();
    });

    it('lists exactly the selected AI states when the ai filter is set', () => {
      const active = BUILT_IN_VIEWS.find((v) => v.id === 'ai-active')?.filter ?? BASE_FILTER;
      const handovers = BUILT_IN_VIEWS.find((v) => v.id === 'ai-handovers')?.filter ?? BASE_FILTER;
      expect(matchesFilter(chat('ai_active'), active, ME)).toBeTrue();
      expect(matchesFilter(chat('handed_over'), active, ME)).toBeFalse();
      expect(matchesFilter(chat('handed_over'), handovers, ME)).toBeTrue();
      expect(matchesFilter(chat('ai_resolved'), handovers, ME)).toBeFalse();
      expect(matchesFilter(makeTicket(), handovers, ME)).toBeFalse();
      const none = { ...BASE_FILTER, ai: ['none'] as const };
      expect(matchesFilter(makeTicket(), none, ME)).toBeTrue();
      expect(matchesFilter(chat('ai_resolved'), none, ME)).toBeFalse();
    });

    it('keeps chats a teammate took over out of "AI handovers" (needs a person), not out of default lists', () => {
      const handovers = BUILT_IN_VIEWS.find((v) => v.id === 'ai-handovers')?.filter ?? BASE_FILTER;
      const base = chat('handed_over');
      const takenOver = makeTicket({
        channel: 'widget',
        aiChat: {
          state: 'handed_over',
          turns: 1,
          handoverReason: 'agent_takeover',
          handoverAt: '2026-12-01T10:00:00.000Z',
          resolvedBy: null,
        },
      });
      expect(matchesFilter(takenOver, handovers, ME)).toBeFalse();
      expect(matchesFilter(takenOver, DEFAULT_FILTER, ME)).toBeTrue();
      expect(matchesFilter(base, handovers, ME)).toBeTrue();
    });

    it('drops handed-over chats a person answered or was assigned from "AI handovers" only', () => {
      const handovers = BUILT_IN_VIEWS.find((v) => v.id === 'ai-handovers')?.filter ?? BASE_FILTER;
      const base = chat('handed_over');
      const answered = { ...base, firstResponseAt: '2026-12-01T10:05:00.000Z' };
      const assigned = { ...base, assigneeId: ME };
      for (const t of [answered, assigned]) {
        expect(personHasIt(t)).toBeTrue();
        expect(matchesFilter(t, handovers, ME)).toBeFalse();
        expect(matchesFilter(t, DEFAULT_FILTER, ME)).toBeTrue();
        // Still left out when "resolved" is selected too: a handed-over chat never matches it.
        expect(
          matchesFilter(t, { ...BASE_FILTER, ai: ['handed_over', 'resolved'] }, ME),
        ).toBeFalse();
      }
      expect(personHasIt(base)).toBeFalse();
      // Other AI filters are not narrowed by it: an assigned chat the AI resolved still matches.
      const resolved = { ...chat('ai_resolved'), assigneeId: ME };
      expect(matchesFilter(resolved, { ...BASE_FILTER, ai: ['resolved'] }, ME)).toBeTrue();
    });

    it('a live assignment or first reply removes the row from the loaded "AI handovers" list', () => {
      const handovers = BUILT_IN_VIEWS.find((v) => v.id === 'ai-handovers')?.filter ?? BASE_FILTER;
      const base = chat('handed_over');
      const page = { tickets: [base], nextCursor: null };
      const later = '2026-12-01T11:00:00.000Z';
      for (const next of [
        { ...base, assigneeId: ME, updatedAt: later },
        { ...base, firstResponseAt: later, updatedAt: later },
      ]) {
        const { page: after, outcome } = upsertTicket(page, next, handovers, ME);
        expect(outcome).toBe('removed');
        expect(after.tickets).toEqual([]);
      }
    });

    it('round-trips the ai filter through the URL, the list query and saved views', () => {
      const filter = { ...DEFAULT_FILTER, ai: ['resolved', 'handed_over'] as const };
      const params = filterToParams(filter);
      expect(params['ai']).toBe('handed_over,resolved');
      expect(sameFilter(filterFromParams(params), filter)).toBeTrue();
      expect(filterToQuery(filter)['ai']).toBe('handed_over,resolved');
      expect(filterFromQuery({ ai: 'active,bogus' }).ai).toEqual(['active']);
      expect(filterToQuery(DEFAULT_FILTER)['ai']).toBeUndefined();
      expect(activeFilterCount(filter)).toBe(1);
    });

    it('counts the AI views from ticketCounts.ai', () => {
      const counts = {
        status: { open: 4, pending: 1 },
        mine: 2,
        unassigned: 3,
        ai: { active: 5, handedOver: 2 },
      };
      expect(builtInViewCount('ai-active', counts)).toBe(5);
      expect(builtInViewCount('ai-handovers', counts)).toBe(2);
      expect(builtInViewCount('ai-active', { ...counts, ai: undefined })).toBeUndefined();
    });
  });
});
