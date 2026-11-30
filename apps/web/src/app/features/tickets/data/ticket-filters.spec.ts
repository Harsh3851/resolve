import { makeTicket } from './fixtures.spec';
import {
  BASE_FILTER,
  DEFAULT_FILTER,
  activeFilterCount,
  filterFromParams,
  filterToParams,
  filterToQuery,
  matchesFilter,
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
});
