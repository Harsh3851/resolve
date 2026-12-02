import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { JobQueue } from '../../src/infra/jobs/queue.js';
import type { JobContext } from '../../src/infra/jobs/runner.js';
import { MailQuotaError } from '../../src/infra/mail/guarded-mailer.js';
import { MailTransportError, type Mailer } from '../../src/infra/mail/mailer.js';
import {
  mailDeferral,
  mailSendHandler,
  type TicketJobDeps,
} from '../../src/modules/tickets/jobs.js';

/*
 * Replies that fail for reasons that are not the message's fault wait instead of spending
 * delivery attempts (review M3, ADR-0018/0020): our own budget, the operator pause, Gmail's
 * sending limit (with or without a reset time) and refused transport credentials. Without the
 * last one, a revoked refresh token dead-lettered every reply within the hour.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-02T10:20:00.000Z');

describe('mailDeferral', () => {
  it('defers refused credentials 15 minutes, spending no attempt', () => {
    const err = new MailTransportError('auth', 'mail delivery failed: Gmail API 403', {
      status: 403,
    });
    expect(mailDeferral(err, NOW)).toEqual({ reason: 'auth', at: NOW + 15 * MIN });
  });

  it('defers a provider quota to its reset time, floored at 60 s and capped at 24 h', () => {
    const quota = (retryAfterMs?: number) =>
      new MailTransportError('quota', 'mail delivery failed: Gmail API 429', {
        status: 429,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    expect(mailDeferral(quota(2 * HOUR), NOW)).toEqual({ reason: 'provider', at: NOW + 2 * HOUR });
    // Retry-After: 0 (or a reset already in the past) must not re-run the job at once.
    expect(mailDeferral(quota(0), NOW)).toEqual({ reason: 'provider', at: NOW + MIN });
    expect(mailDeferral(quota(5_000), NOW)).toEqual({ reason: 'provider', at: NOW + MIN });
    expect(mailDeferral(quota(3 * 24 * HOUR), NOW)).toEqual({
      reason: 'provider',
      at: NOW + 24 * HOUR,
    });
    // No reset time at all (a plain 429): an hour, not the attempt-spending retry path.
    expect(mailDeferral(quota(), NOW)).toEqual({ reason: 'provider', at: NOW + HOUR });
  });

  it('keeps our own budget windows and the operator pause', () => {
    expect(mailDeferral(new MailQuotaError('paused'), NOW)).toEqual({
      reason: 'paused',
      at: NOW + 15 * MIN,
    });
    expect(mailDeferral(new MailQuotaError('recipient'), NOW)).toEqual({
      reason: 'recipient',
      at: Date.parse('2026-12-02T11:00:00.000Z'),
    });
    expect(mailDeferral(new MailQuotaError('budget'), NOW)).toEqual({
      reason: 'budget',
      at: Date.parse('2026-12-03T00:00:00.000Z'),
    });
  });

  it('does not defer real delivery failures (they spend attempts and can dead-letter)', () => {
    for (const kind of ['transient', 'permanent'] as const) {
      expect(mailDeferral(new MailTransportError(kind, 'x'), NOW)).toBeUndefined();
    }
    expect(
      mailDeferral(new MailTransportError('transient', 'x', { outcomeUnknown: true }), NOW),
    ).toBeUndefined();
    expect(mailDeferral(new Error('boom'), NOW)).toBeUndefined();
    expect(mailDeferral('boom', NOW)).toBeUndefined();
  });
});

describe('mail.send with refused transport credentials', () => {
  function harness(failure: Error) {
    const lines: string[] = [];
    const logger = pino(
      { level: 'info' },
      new Writable({
        write(chunk: Buffer, _enc, cb) {
          lines.push(chunk.toString());
          cb();
        },
      }),
    );
    const deliveries: { status: string; attempts: number; error?: string }[] = [];
    const enqueued: { runAt?: Date; idempotencyKey?: string; maxAttempts?: number }[] = [];
    const mailer: Mailer = { send: () => Promise.reject(failure) };
    const deps = {
      tickets: {
        loadForDelivery: () =>
          Promise.resolve({
            message: {
              text: 'Hello',
              htmlSanitized: null,
              email: { messageId: 'm1@resolve.test', inReplyTo: null, references: [] },
              delivery: { status: 'queued', attempts: 3 },
            },
            ticket: {
              subject: 'Help',
              channelId: null,
              replyToken: 'tok',
              customer: { email: 'casey@example.org' },
            },
            customerContacted: true,
            workspaceCreatedAt: null,
            senderUserId: null,
            accountId: null,
            reputation: {},
          }),
        recordDelivery: (_ws: string, _id: string, d: (typeof deliveries)[number]) => {
          deliveries.push(d);
          return Promise.resolve();
        },
      },
      clock: { now: () => new Date() },
      channels: { replyChannel: () => Promise.resolve(null) },
      queue: {
        enqueue: (j: (typeof enqueued)[number]) => {
          enqueued.push(j);
          return Promise.resolve();
        },
      } as unknown as JobQueue,
      mailer,
      inboundAddress: null,
      logger,
    } as unknown as TicketJobDeps;
    const job = {
      id: 'j1',
      type: 'mail.send',
      workspaceId: '01JABCDEFGHJKMNPQRSTVWXYZ0',
      payload: { messageId: '0123456789abcdef01234567' },
      attempt: 8,
      maxAttempts: 8,
      finalAttempt: true,
      signal: new AbortController().signal,
      assertLease: () => Promise.resolve(),
    } satisfies JobContext;
    return { run: () => mailSendHandler(deps)(job), deliveries, enqueued, log: () => lines };
  }

  it('waits 15 minutes even on the final attempt, keeps the attempt count, and logs at error', async () => {
    const h = harness(
      new MailTransportError(
        'auth',
        'mail delivery failed: Gmail token endpoint 400 invalid_grant',
        {
          status: 400,
        },
      ),
    );
    const before = Date.now();
    await h.run(); // resolves: the job is not failed, so it never reaches the dead letter
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]).toMatchObject({ status: 'queued', attempts: 3 });
    expect(h.deliveries[0]?.error).toMatch(/^mail transport credentials refused; retrying at /);
    expect(h.enqueued).toHaveLength(1);
    const wait = (h.enqueued[0]?.runAt?.getTime() ?? 0) - before;
    expect(wait).toBeGreaterThanOrEqual(15 * MIN - 1_000);
    expect(wait).toBeLessThanOrEqual(20 * MIN + 1_000);
    expect(h.enqueued[0]?.maxAttempts).toBe(8);
    const entry = JSON.parse(h.log().join('').trim().split('\n').at(-1) ?? '{}') as Record<
      string,
      unknown
    >;
    expect(entry).toMatchObject({ level: 50, failure: 'auth', status: 400 });
    expect(String(entry['msg'])).toContain('refused its credentials');
  });

  it('still dead-letters a transient failure on the final attempt', async () => {
    const h = harness(new MailTransportError('transient', 'mail delivery failed: Gmail API 503'));
    await expect(h.run()).rejects.toMatchObject({ kind: 'transient' });
    expect(h.deliveries[0]).toMatchObject({ status: 'failed', attempts: 8 });
    expect(h.enqueued).toHaveLength(0);
  });
});
