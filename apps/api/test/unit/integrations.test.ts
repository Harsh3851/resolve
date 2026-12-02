import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';
import type { EventDoc } from '../../src/infra/mongo/outbox.js';
import { csatKey, signCsatToken, verifyCsatToken } from '../../src/modules/analytics/csat-token.js';
import { csvCell, csvRow } from '../../src/modules/analytics/csv.js';
import { durationAgg, percentile } from '../../src/modules/analytics/rollup.js';
import {
  localDay,
  localDayRange,
  nextDay,
  startOfLocalDay,
} from '../../src/modules/analytics/time.js';
import { webhookEventsFor } from '../../src/modules/webhooks/events.js';
import { parseRetryAfter, retryDelayMs } from '../../src/modules/webhooks/service.js';
import { signWebhook, verifyWebhook } from '../../src/modules/webhooks/signing.js';

/** Phase 6 units: signing, backoff, event mapping, local days, percentiles, CSV, CSAT tokens. */

describe('webhook signing', () => {
  it('signs t.body with every secret and verifies in constant time with a tolerance', () => {
    const header = signWebhook(['whsec_new', 'whsec_old'], 1_700_000_000, '{"a":1}');
    expect(header).toMatch(/^t=1700000000,v1=[a-f0-9]{64},v1=[a-f0-9]{64}$/);
    expect(verifyWebhook('whsec_new', header, '{"a":1}', 1_700_000_100)).toBe('ok');
    expect(verifyWebhook('whsec_old', header, '{"a":1}', 1_700_000_100)).toBe('ok');
    expect(verifyWebhook('whsec_new', header, '{"a":2}', 1_700_000_100)).toBe('mismatch');
    expect(verifyWebhook('whsec_new', header, '{"a":1}', 1_700_000_301)).toBe('stale');
    expect(verifyWebhook('whsec_new', 't=abc,v1=zz', '{"a":1}', 1_700_000_000)).toBe('malformed');
  });

  it('backs off with equal jitter, capped at 6 h, and reads Retry-After', () => {
    const l = { backoffBaseMs: 30_000, backoffCapMs: 21_600_000 };
    expect(retryDelayMs(1, l, () => 0)).toBe(30_000);
    expect(retryDelayMs(1, l, () => 1)).toBe(60_000);
    expect(retryDelayMs(13, l, () => 0)).toBe(10_800_000);
    expect(retryDelayMs(13, l, () => 1)).toBe(21_600_000);
    const now = new Date('2026-11-30T10:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('Mon, 30 Nov 2026 10:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('soon', now)).toBeNull();
  });
});

describe('webhook event mapping', () => {
  const ev = (type: EventDoc['type'], data: unknown): EventDoc => ({
    _id: new mongoose.Types.ObjectId(),
    workspaceId: 'W',
    seq: 1,
    type,
    data,
    actor: { type: 'system', id: null },
    createdAt: new Date(),
  });

  it('derives resolved/replied/received/approved events with stable ids', () => {
    const resolved = ev('ticket.updated', { ticket: { status: 'resolved' }, changes: ['status'] });
    const out = webhookEventsFor(resolved).map((e) => e.type);
    expect(out).toEqual(['ticket.updated', 'ticket.resolved']);
    expect(webhookEventsFor(resolved)[1]?.id).toBe(webhookEventsFor(resolved)[1]?.id);
    expect(
      webhookEventsFor(ev('message.created', { message: { direction: 'out' } }))[0]?.type,
    ).toBe('ticket.replied');
    expect(webhookEventsFor(ev('message.created', { message: { direction: 'in' } }))[0]?.type).toBe(
      'message.received',
    );
    expect(webhookEventsFor(ev('message.created', { message: { direction: 'internal' } }))).toEqual(
      [],
    );
    expect(webhookEventsFor(ev('ai.draft.changed', { status: 'proposed' }))).toEqual([]);
    expect(webhookEventsFor(ev('ai.draft.changed', { status: 'sent' }))[0]?.type).toBe(
      'draft.approved',
    );
    expect(webhookEventsFor(ev('sla.breached', {}))[0]?.type).toBe('sla.breached');
    expect(webhookEventsFor(ev('csat.received', {}))[0]?.type).toBe('csat.received');
    expect(webhookEventsFor(ev('channel.changed', {}))).toEqual([]);
  });

  it('sends ticket.deleted with ids only and ticket.restored with the ticket; profile changes send nothing', () => {
    const data = {
      ticketId: '6748a1f2c3d4e5f6a7b8c9d0',
      number: 7,
      reason: 'spam',
      deletedAt: '2026-12-01T10:00:00.000Z',
    };
    const [deleted] = webhookEventsFor(ev('ticket.deleted', data));
    expect(deleted?.type).toBe('ticket.deleted');
    expect(deleted?.data).toEqual(data);
    const ticket = { id: '6748a1f2c3d4e5f6a7b8c9d0', number: 7 };
    const [restored] = webhookEventsFor(ev('ticket.restored', { ticket }));
    expect(restored?.type).toBe('ticket.restored');
    expect(restored?.data).toEqual({ ticket });
    expect(webhookEventsFor(ev('member.updated', { userId: 'U', displayName: 'X' }))).toEqual([]);
  });
});

describe('local days', () => {
  it('handles offsets and DST transitions', () => {
    expect(localDay(new Date('2026-11-09T18:29:59Z'), 'Asia/Kolkata')).toBe('2026-11-09');
    expect(localDay(new Date('2026-11-09T18:30:00Z'), 'Asia/Kolkata')).toBe('2026-11-10');
    expect(startOfLocalDay('2026-11-10', 'Asia/Kolkata').toISOString()).toBe(
      '2026-11-09T18:30:00.000Z',
    );
    const spring = localDayRange('2026-03-08', 'America/New_York');
    expect(spring.start.toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect((spring.end.getTime() - spring.start.getTime()) / 3_600_000).toBe(23);
    const autumn = localDayRange('2026-11-01', 'America/New_York');
    expect((autumn.end.getTime() - autumn.start.getTime()) / 3_600_000).toBe(25);
    const london = localDayRange('2026-03-29', 'Europe/London');
    expect((london.end.getTime() - london.start.getTime()) / 3_600_000).toBe(23);
    expect(startOfLocalDay('2026-11-10', 'UTC').toISOString()).toBe('2026-11-10T00:00:00.000Z');
    expect(nextDay('2026-12-31')).toBe('2027-01-01');
    // Chatham Islands (+13:45 in summer) and a half-hour negative zone.
    expect(localDay(new Date('2026-12-31T10:15:00Z'), 'Pacific/Chatham')).toBe('2027-01-01');
    expect(localDay(new Date('2026-07-01T02:00:00Z'), 'America/St_Johns')).toBe('2026-06-30');
  });
});

describe('percentiles and CSV', () => {
  it('uses nearest-rank percentiles and log buckets', () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4], 0.9)).toBe(4);
    expect(percentile([], 0.5)).toBeNull();
    const agg = durationAgg([30, 3_600, 90_000]);
    expect(agg).toMatchObject({ count: 3, sumSec: 93_630, medianSec: 3_600, p90Sec: 90_000 });
    expect(agg.hist.reduce((a, b) => a + b, 0)).toBe(3);
  });

  it('neutralises formula cells and quotes per RFC 4180', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-1')).toBe("'-1");
    expect(csvCell('@x')).toBe("'@x");
    expect(csvCell('\t=x')).toBe("'\t=x");
    expect(csvCell('\r=x')).toBe(`"'\r=x"`);
    expect(csvCell(' =x')).toBe("' =x");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell(-5)).toBe('-5'); // numbers are numbers
    expect(csvCell(null)).toBe('');
    expect(csvRow(['a', 1, null])).toBe('a,1,\r\n');
  });
});

describe('CSAT tokens', () => {
  const key = csatKey('access-secret-0123456789-abcdefghijklmnop');
  const payload = {
    w: '01JDZ8Q6V3C2M4X7Y9B0N1P2RA',
    t: 'a'.repeat(24),
    n: 'nonce',
    e: 2_000_000_000,
  };

  it('verifies only untampered, unexpired tokens signed with the derived key', () => {
    const token = signCsatToken(key, payload);
    expect(verifyCsatToken(key, token, 1_000_000_000_000)).toEqual(payload);
    expect(verifyCsatToken(key, token, 2_000_000_000_000)).toBeNull(); // expired
    expect(verifyCsatToken(csatKey('other-secret-0123456789-abcdefghijklm'), token, 0)).toBeNull();
    const [v, body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload, t: 'b'.repeat(24) })).toString(
      'base64url',
    );
    expect(verifyCsatToken(key, `${v ?? ''}.${forged}.${mac ?? ''}`, 0)).toBeNull();
    expect(verifyCsatToken(key, `v2.${body ?? ''}.${mac ?? ''}`, 0)).toBeNull();
    expect(verifyCsatToken(key, 'garbage', 0)).toBeNull();
  });
});
