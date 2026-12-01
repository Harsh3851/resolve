import { type AnalyticsDay } from '@resolve/shared';
import { timeZones } from '../analytics.page';
import {
  addDays,
  displayDay,
  formatRate,
  formatSeconds,
  lastComputed,
  localToday,
  niceMax,
  presetRange,
  rangeLength,
  rangeProblem,
  volumeBuckets,
} from './analytics-view';

function day(d: string, byChannel: Record<string, number>, computedAt = `${d}T12:00:00.000Z`) {
  const total = Object.values(byChannel).reduce((a, b) => a + b, 0);
  return { day: d, created: { total, byChannel }, computedAt } as unknown as AnalyticsDay;
}

describe('analytics view helpers', () => {
  it('counts days in the reporting time zone', () => {
    const now = new Date('2026-12-01T20:00:00.000Z');
    expect(localToday('Asia/Kolkata', now)).toBe('2026-12-02');
    expect(localToday('UTC', now)).toBe('2026-12-01');
    expect(localToday('Not/AZone', now)).toBe('2026-12-01');
    expect(presetRange(7, 'UTC', now)).toEqual({ from: '2026-11-25', to: '2026-12-01' });
  });

  it('does calendar arithmetic and range checks', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(rangeLength({ from: '2026-12-01', to: '2026-12-01' })).toBe(1);
    expect(rangeProblem({ from: '2026-12-02', to: '2026-12-01' }, '2026-12-05')).toContain(
      'on or before',
    );
    expect(rangeProblem({ from: '2024-01-01', to: '2026-12-01' }, '2026-12-05')).toContain('366');
    expect(rangeProblem({ from: '', to: '2026-12-01' }, '2026-12-05')).toContain('both');
    expect(rangeProblem({ from: '2026-11-01', to: '2026-12-01' }, '2026-12-05')).toBeNull();
  });

  it('formats values for people', () => {
    expect(displayDay('2026-12-05')).toBe('05-12-2026');
    expect(formatSeconds(null)).toBe('–');
    expect(formatSeconds(7500)).toBe('2h 5m');
    expect(formatRate(0.874)).toBe('87%');
    expect(formatRate(null)).toBe('–');
    expect(niceMax(0)).toBe(2);
    expect(niceMax(3)).toBe(4);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(13)).toBe(20);
    expect(niceMax(41)).toBe(100);
  });

  it('fills days without a rollup with zero, per channel', () => {
    const buckets = volumeBuckets(
      [day('2026-11-29', { email: 2, widget: 1 }), day('2026-12-01', { api: 3 })],
      { from: '2026-11-29', to: '2026-12-01' },
    );
    expect(buckets.map((b) => b.total)).toEqual([3, 0, 3]);
    expect(buckets[0]?.byChannel).toEqual({ email: 2, widget: 1, api: 0 });
    expect(buckets[0]?.label).toBe('29-11');
  });

  it('switches to weekly buckets beyond 92 days', () => {
    const buckets = volumeBuckets([day('2026-09-01', { email: 1 })], {
      from: '2026-09-01',
      to: '2026-12-31',
    });
    expect(buckets.length).toBe(18);
    expect(buckets[0]?.label).toBe('w/c 01-09');
    expect(buckets[0]?.total).toBe(1);
  });

  it('reports when the numbers were last refreshed', () => {
    expect(lastComputed([])).toBeNull();
    expect(
      lastComputed([
        day('2026-11-30', {}, '2026-12-01T09:00:00.000Z'),
        day('2026-12-01', {}, '2026-12-01T10:00:00.000Z'),
      ]),
    ).toBe('2026-12-01T10:00:00.000Z');
  });

  it('offers time zones under their current names, UTC first', () => {
    const zones = timeZones('Etc/GMT+5');
    expect(zones[0]).toBe('UTC');
    expect(zones).toContain('Asia/Kolkata');
    expect(zones).not.toContain('Asia/Calcutta');
    expect(zones).toContain('Etc/GMT+5');
  });
});
