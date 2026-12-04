import { makeMessage, makeTicket } from './fixtures.spec';
import {
  DeliveryLog,
  PatchSet,
  appendPage,
  mergeMessages,
  mergeRefetch,
  removeTickets,
  upsertTicket,
} from './live-list';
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
  it('orders same-millisecond versions by event seq only (newer wins)', () => {
    const same = { ...newer, subject: 'same time' };
    const page = { tickets: [newer], nextCursor: null };
    expect(upsertTicket(page, same, DEFAULT_FILTER, null).outcome).toBe('ignored');
    expect(upsertTicket(page, same, DEFAULT_FILTER, null, true).outcome).toBe('updated');
  });

  it('a refetch never reverts a row the screen has in a newer version', () => {
    const live = { ...older, status: 'pending' as const, updatedAt: at(15) };
    const merged = mergeRefetch(
      { tickets: [live], nextCursor: null },
      { tickets: [older, newer], nextCursor: 'c' },
    );
    expect(merged.tickets.map((t) => t.status)).toEqual(['pending', 'open']);
    expect(merged.nextCursor).toBe('c');
  });

  it('settle drops a patch at once when the event beat the HTTP response (no fallback)', () => {
    const { set, id } = new PatchSet().add(newer, { status: 'resolved' });
    const eventVersion = { ...newer, status: 'resolved' as const, updatedAt: at(16) };
    // observe() ran first (the event), while the patch was not settled yet...
    const afterEvent = set.observe(eventVersion);
    expect(afterEvent.has([id])).toBeTrue();
    // ...so settle() must see the newer base and finish the patch.
    expect(afterEvent.settle(id, eventVersion).has([id])).toBeFalse();
    expect(afterEvent.settle(id, newer).has([id])).toBeTrue();
  });

  it('merges a fetched thread by id, keeping identity and local-only messages', () => {
    const a = makeMessage({ createdAt: at(1) });
    const b = makeMessage({ createdAt: at(2) });
    const local = makeMessage({ createdAt: at(3), direction: 'out' });
    const merged = mergeMessages([a, b, local], [{ ...a }, { ...b, text: 'edited' }]);
    expect(merged[0]).toBe(a);
    expect(merged[1]).not.toBe(b);
    expect(merged[2]).toBe(local);
  });
});

/*
 * A reply is delivered by the job queue as soon as it commits, so its "sent" event can reach the
 * page before a response that still shows it queued (e2e ticketing-flows: the reply stayed
 * "Queued" until a reload).
 */
describe('DeliveryLog', () => {
  const queued = { status: 'queued' as const, attempts: 0, lastError: null, sentAt: null };
  const sent = { status: 'sent' as const, attempts: 1, lastError: null, sentAt: at(9) };
  const failed = { status: 'failed' as const, attempts: 5, lastError: 'refused', sentAt: null };
  const reply = makeMessage({ direction: 'out', delivery: queued });

  it('keeps a state heard before the message was on screen (the event beat the response)', () => {
    const log = new DeliveryLog();
    log.record(reply.id, sent);
    // The response of the request that created the message arrives last, in its first state.
    expect(log.settle(reply).delivery).toEqual(sent);
  });

  it('a fetch that was read before the event does not undo it', () => {
    const log = new DeliveryLog();
    const started = log.mark();
    log.record(reply.id, sent);
    expect(log.settle(reply, started).delivery).toEqual(sent);
  });

  it('a response to a request started after the event stands (retry after a failure)', () => {
    const log = new DeliveryLog();
    log.record(reply.id, failed);
    const started = log.mark();
    const retried = { ...reply, delivery: queued };
    expect(log.settle(retried, started)).toBe(retried);
    // The retry is then delivered while a refetch from before it is still in flight.
    log.record(reply.id, sent);
    expect(log.settle({ ...reply, delivery: failed }, started).delivery).toEqual(sent);
  });

  it('the latest state heard wins; other messages and notes are returned as they are', () => {
    const log = new DeliveryLog();
    log.record(reply.id, { ...queued, attempts: 1, lastError: 'timeout' });
    log.record(reply.id, sent);
    expect(log.settle(reply).delivery).toEqual(sent);
    const other = makeMessage({ direction: 'out', delivery: queued });
    expect(log.settle(other)).toBe(other);
    const note = makeMessage({ id: reply.id, direction: 'internal', delivery: null });
    expect(log.settle(note)).toBe(note);
  });

  it('forgets what it heard when another ticket is opened', () => {
    const log = new DeliveryLog();
    log.record(reply.id, sent);
    log.clear();
    expect(log.settle(reply)).toBe(reply);
    // Marks taken before the clear stay valid: later events are still newer than them.
    const started = log.mark();
    log.record(reply.id, sent);
    expect(log.settle(reply, started).delivery).toEqual(sent);
  });
});
