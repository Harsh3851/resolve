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

  it('measures the window from the AI handover, not from the chat start (ADR-0019)', () => {
    // Chat started at T0; the AI handed over at T0 + 50 min with a 60 min first-response target.
    const handover = T0 + 50 * MIN;
    const t = makeTicket({
      createdAt: created,
      slaStartedAt: iso(handover),
      sla: {
        firstResponseDueAt: iso(handover + 60 * MIN),
        resolutionDueAt: null,
        firstResponseBreachedAt: null,
        resolutionBreachedAt: null,
        nextDueAt: iso(handover + 60 * MIN),
        breached: false,
      },
    });
    expect(slaTimers(t, handover + 20 * MIN)[0]?.state).toBe('on_track');
    // 20 min left of a 60 min window (one third) is on track measured from the handover; from
    // creation (110 min window, quarter = 27.5 min) it would already be at risk.
    expect(slaTimers(t, handover + 40 * MIN)[0]?.state).toBe('on_track');
    expect(slaTimers({ ...t, slaStartedAt: null }, handover + 40 * MIN)[0]?.state).toBe('at_risk');
  });
});
