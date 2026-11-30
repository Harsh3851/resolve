import { makeTicket } from './fixtures.spec';
import { formatDuration, slaSummary, slaTimers } from './sla';

const T0 = Date.parse('2026-11-30T09:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const MIN = 60_000;

describe('SLA timers', () => {
  const created = iso(T0);

  it('formats durations compactly', () => {
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(12 * MIN)).toBe('12m');
    expect(formatDuration(125 * MIN)).toBe('2h 5m');
    expect(formatDuration(120 * MIN)).toBe('2h');
    expect(formatDuration(52 * 60 * MIN)).toBe('2d 4h');
  });

  it('is on track early, at risk near the deadline, overdue after it', () => {
    const t = makeTicket({
      createdAt: created,
      sla: {
        firstResponseDueAt: iso(T0 + 240 * MIN),
        resolutionDueAt: null,
        firstResponseBreachedAt: null,
        resolutionBreachedAt: null,
        nextDueAt: iso(T0 + 240 * MIN),
        breached: false,
      },
    });
    expect(slaSummary(t, T0 + 10 * MIN)).toEqual(
      jasmine.objectContaining({ state: 'on_track', text: '3h 50m left' }),
    );
    // 25 % of a 4 h window is 1 h.
    expect(slaSummary(t, T0 + 190 * MIN)?.state).toBe('at_risk');
    expect(slaSummary(t, T0 + 245 * MIN)).toEqual(
      jasmine.objectContaining({ state: 'breached', text: 'overdue 5m' }),
    );
  });

  it('reports a recorded breach and a met target', () => {
    const t = makeTicket({
      createdAt: created,
      firstResponseAt: iso(T0 + 5 * MIN),
      sla: {
        firstResponseDueAt: iso(T0 + 60 * MIN),
        resolutionDueAt: iso(T0 + 120 * MIN),
        firstResponseBreachedAt: null,
        resolutionBreachedAt: iso(T0 + 120 * MIN),
        nextDueAt: null,
        breached: true,
      },
    });
    const timers = slaTimers(t, T0 + 200 * MIN);
    expect(timers.map((x) => [x.kind, x.state])).toEqual([
      ['first_response', 'met'],
      ['resolution', 'breached'],
    ]);
    expect(slaSummary(t, T0 + 200 * MIN)?.state).toBe('breached');
  });

  it('shows nothing when no policy applies', () => {
    expect(slaSummary(makeTicket(), T0)).toBeNull();
    expect(slaTimers(makeTicket(), T0)).toEqual([]);
  });
});
