import { makeTicket } from './fixtures.spec';
import { PatchSet, appendPage, removeTickets, upsertTicket } from './live-list';
import { DEFAULT_FILTER } from './ticket-filters';

const at = (h: number): string => `2026-11-30T${String(h).padStart(2, '0')}:00:00.000Z`;

describe('live list', () => {
  const older = makeTicket({ lastMessageAt: at(8), updatedAt: at(8) });
  const newer = makeTicket({ lastMessageAt: at(9), updatedAt: at(9) });

  it('inserts a new matching ticket in sort order', () => {
    const t = makeTicket({ lastMessageAt: at(10), updatedAt: at(10) });
    const { page, outcome } = upsertTicket(
      { tickets: [newer, older], nextCursor: null },
      t,
      DEFAULT_FILTER,
      null,
    );
    expect(outcome).toBe('inserted');
    expect(page.tickets.map((x) => x.id)).toEqual([t.id, newer.id, older.id]);
  });

  it('leaves a new ticket that sorts after the loaded page to pagination', () => {
    const oldest = makeTicket({ lastMessageAt: at(1), updatedAt: at(1) });
    const { outcome } = upsertTicket(
      { tickets: [newer, older], nextCursor: 'c1' },
      oldest,
      DEFAULT_FILTER,
      null,
    );
    expect(outcome).toBe('ignored');
  });

  it('replaces a newer version and moves it', () => {
    const bumped = { ...older, lastMessageAt: at(11), updatedAt: at(11) };
    const { page, outcome } = upsertTicket(
      { tickets: [newer, older], nextCursor: null },
      bumped,
      DEFAULT_FILTER,
      null,
    );
    expect(outcome).toBe('updated');
    expect(page.tickets[0]?.id).toBe(older.id);
  });

  it('ignores a stale replay', () => {
    const stale = { ...newer, subject: 'old', updatedAt: at(7) };
    const page = { tickets: [newer], nextCursor: null };
    expect(upsertTicket(page, stale, DEFAULT_FILTER, null).outcome).toBe('ignored');
  });

  it('removes a ticket that no longer matches the view', () => {
    const resolved = { ...newer, status: 'resolved' as const, updatedAt: at(12) };
    const { page, outcome } = upsertTicket(
      { tickets: [newer, older], nextCursor: null },
      resolved,
      DEFAULT_FILTER,
      null,
    );
    expect(outcome).toBe('removed');
    expect(page.tickets.map((x) => x.id)).toEqual([older.id]);
  });

  it('appends pages without duplicating live inserts, and drops merged sources', () => {
    const page = appendPage(
      { tickets: [newer], nextCursor: 'c' },
      { tickets: [newer, older], nextCursor: null },
    );
    expect(page.tickets.map((x) => x.id)).toEqual([newer.id, older.id]);
    expect(removeTickets(page, [newer.id]).tickets.map((x) => x.id)).toEqual([older.id]);
  });

  describe('PatchSet (optimistic updates)', () => {
    it('shows a change at once and reverts it when dropped', () => {
      const { set, id } = new PatchSet().add(newer, { status: 'resolved' });
      expect(set.apply(newer).status).toBe('resolved');
      expect(set.pendingFor(newer.id)).toBeTrue();
      expect(set.drop(id).apply(newer).status).toBe('open');
    });

    it('keeps a settled change until a newer server version arrives', () => {
      const added = new PatchSet().add(newer, { status: 'resolved' });
      let set = added.set.settle(added.id);
      // A replay of the same version does not end it (no flicker back to "open").
      set = set.observe(newer);
      expect(set.apply(newer).status).toBe('resolved');
      const server = { ...newer, status: 'resolved' as const, updatedAt: at(13) };
      set = set.observe(server);
      expect(set.patches.length).toBe(0);
    });

    it('does not end an unsettled change on unrelated events', () => {
      const { set } = new PatchSet().add(newer, { priority: 'urgent' });
      const after = set.observe({ ...newer, updatedAt: at(14) });
      expect(after.apply(newer).priority).toBe('urgent');
    });

    it('issues unique ids across derived sets', () => {
      const a = new PatchSet().add(newer, { status: 'pending' });
      const b = a.set.add(older, { status: 'pending' });
      expect(b.id).not.toBe(a.id);
    });
  });
});
