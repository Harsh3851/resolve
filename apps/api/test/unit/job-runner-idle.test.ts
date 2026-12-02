import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobDoc, JobQueue } from '../../src/infra/jobs/queue.js';
import {
  JobRunner,
  maxIdlePollMsForRole,
  WORKER_MAX_IDLE_POLL_MS,
} from '../../src/infra/jobs/runner.js';
import { silentLogger } from '../helpers/test-app.js';

/*
 * Idle backoff of the job runner (Render/Atlas free-tier bandwidth): polls that find nothing
 * double the interval up to the ceiling; an enqueue wakes it at once, and work resets it.
 */

interface FakeQueue {
  claims: number[];
  pending: JobDoc[];
  failClaims: boolean;
  enqueue(): void;
  queue: JobQueue;
}

function fakeQueue(): FakeQueue {
  const listeners = new Set<() => void>();
  const state: FakeQueue = {
    claims: [],
    pending: [],
    failClaims: false,
    enqueue() {
      for (const l of listeners) l();
    },
    queue: undefined as unknown as JobQueue,
  };
  state.queue = {
    leaseMs: 60_000,
    onEnqueue(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    claim() {
      state.claims.push(Date.now());
      if (state.failClaims) return Promise.reject(new Error('mongo unavailable'));
      return Promise.resolve(state.pending.shift() ?? null);
    },
    reclaimExpired: () => Promise.resolve(0),
    complete: () => Promise.resolve(),
    heartbeat: () => Promise.resolve(true),
    holdsLease: () => Promise.resolve(true),
    fail: () => Promise.resolve('dead'),
    defer: () => Promise.resolve(),
    release: () => Promise.resolve(),
  } as unknown as JobQueue;
  return state;
}

function job(id: number): JobDoc {
  return {
    _id: `job-${String(id)}`,
    type: 'test.job',
    workspaceId: null,
    payload: {},
    priorityClass: 'interactive',
    attempts: 1,
    maxAttempts: 3,
    requestId: null,
    lockedBy: 'w',
    leaseToken: 't',
  } as unknown as JobDoc;
}

/** Lets pending promise callbacks (claim, handler, finally) run between timer steps. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
}

describe('job runner idle backoff', () => {
  let runner: JobRunner | undefined;
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(async () => {
    await runner?.stop();
    runner = undefined;
    vi.useRealTimers();
  });

  it('backs off to the ceiling while idle (about 8 claims a minute instead of 120)', async () => {
    const q = fakeQueue();
    runner = new JobRunner(q.queue, silentLogger, { pollMs: 500, maxIdlePollMs: 8_000 });
    runner.register('test.job', () => Promise.resolve());
    runner.start();
    await flush();
    await advance(60_000);
    // 0, then 1 s, 2 s, 4 s, 8 s gaps, then every 8 s.
    const gaps = q.claims.slice(1).map((t, i) => t - (q.claims[i] ?? 0));
    expect(gaps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
    expect(Math.max(...gaps)).toBe(8_000);
    expect(q.claims.length).toBeLessThanOrEqual(12);
    expect(runner.pollDelayMs).toBe(8_000);
  });

  it('claims at once when a job is enqueued in-process, and polls fast again after work', async () => {
    const q = fakeQueue();
    const ran: string[] = [];
    runner = new JobRunner(q.queue, silentLogger, { pollMs: 500, maxIdlePollMs: 8_000 });
    runner.register('test.job', (ctx) => {
      ran.push(ctx.id);
      return Promise.resolve();
    });
    runner.start();
    await advance(30_000);
    expect(runner.pollDelayMs).toBe(8_000);
    const before = q.claims.length;
    q.pending.push(job(1));
    q.enqueue();
    await flush();
    expect(ran).toEqual(['job-1']); // no waiting for the 8 s poll
    expect(q.claims.length).toBeGreaterThan(before);
    await runner.idle();
    await flush();
    // Work was found: the next poll is at the fast rate (doubling again only once idle).
    expect(runner.pollDelayMs).toBeLessThanOrEqual(1_000);
  });

  it('finds a delayed job (retry/runAt) within the idle ceiling', async () => {
    const q = fakeQueue();
    const ran: string[] = [];
    runner = new JobRunner(q.queue, silentLogger, { pollMs: 500, maxIdlePollMs: 8_000 });
    runner.register('test.job', (ctx) => {
      ran.push(ctx.id);
      return Promise.resolve();
    });
    runner.start();
    await advance(60_000);
    // A job becomes due without any in-process wake-up (enqueued by another process).
    q.pending.push(job(2));
    await advance(8_000);
    expect(ran).toEqual(['job-2']);
  });

  it('defaults the ceiling to 16 x pollMs and also backs off while claims fail', async () => {
    const q = fakeQueue();
    q.failClaims = true;
    runner = new JobRunner(q.queue, silentLogger, { pollMs: 25 });
    runner.register('test.job', () => Promise.resolve());
    runner.start();
    await advance(5_000);
    expect(runner.pollDelayMs).toBe(400);
    const gaps = q.claims.slice(1).map((t, i) => t - (q.claims[i] ?? 0));
    expect(Math.max(...gaps)).toBe(400);
  });
});

describe('idle ceiling per process role', () => {
  it('keeps the 8 s default for ROLE=all and lowers it to 2 s for a separate worker', () => {
    expect(maxIdlePollMsForRole('all')).toBeUndefined();
    expect(maxIdlePollMsForRole('http')).toBeUndefined();
    expect(maxIdlePollMsForRole('worker')).toBe(WORKER_MAX_IDLE_POLL_MS);
    expect(WORKER_MAX_IDLE_POLL_MS).toBe(2_000);
  });
});
