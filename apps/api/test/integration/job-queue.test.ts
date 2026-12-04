import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/infra/clock.js';
import { JobQueue, PermanentJobError } from '../../src/infra/jobs/queue.js';
import { JobRunner } from '../../src/infra/jobs/runner.js';
import { createMongo, type MongoHandle } from '../../src/infra/mongo/connection.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { silentLogger } from '../helpers/test-app.js';

/** Queue semantics the ticketing module relies on (ADR-0009): fairness, fencing, DLQ, replay. */
let replSet: MongoMemoryReplSet;
let mongo: MongoHandle;
const WS_A = '01JDZ8Q6V3C2M4X7Y9B0N1P2RA';
const WS_B = '01JDZ8Q6V3C2M4X7Y9B0N1P2RB';
const sys = <T>(fn: () => Promise<T>) => runAsSystem('test: job queue', fn);

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  mongo = createMongo({
    uri: replSet.getUri('resolve_jobs'),
    autoIndex: true,
    logger: silentLogger,
  });
  await mongo.connect();
});
afterAll(async () => {
  await mongo.close();
  await replSet.stop();
});

async function waitFor(fn: () => Promise<boolean>, ms = 5_000) {
  const started = Date.now();
  while (!(await fn())) {
    if (Date.now() - started > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('job queue', () => {
  it('claims round-robin across workspaces so one backlog cannot starve another', async () => {
    const queue = new JobQueue(mongo.connection);
    for (let i = 0; i < 20; i++)
      await sys(() => queue.enqueue({ type: 'fair.t', workspaceId: WS_A }));
    await sys(() => queue.enqueue({ type: 'fair.t', workspaceId: WS_B }));
    const order: (string | null)[] = [];
    for (let i = 0; i < 3; i++) {
      const job = await sys(() => queue.claim('w1', ['interactive'], ['fair.t']));
      if (!job) throw new Error('no job');
      order.push(job.workspaceId);
      await sys(() => queue.complete(job));
    }
    expect(order).toContain(WS_B);
    expect(order.indexOf(WS_B)).toBeLessThanOrEqual(1);
  });

  it('a saturated tenant with a huge backlog hides neither other tenants nor system jobs (RH2)', async () => {
    // Re-review probe: 1200 old jobs for A, then one for B and one system job. Claims used to
    // return A x4 then null, because only the 1000 oldest due jobs were looked at.
    const queue = new JobQueue(mongo.connection, { workspaceCap: 4 });
    const old = new Date(Date.now() - 3_600_000);
    await sys(() =>
      mongo.connection.collection('jobs').insertMany(
        Array.from({ length: 1200 }, (_, i) => ({
          type: 'probe.t',
          workspaceId: WS_A,
          payload: {},
          status: 'queued',
          priorityClass: 'interactive',
          attempts: 0,
          maxAttempts: 3,
          runAt: new Date(old.getTime() + i),
          idempotencyKey: `probe:${i}`,
          createdAt: old,
          updatedAt: old,
        })),
      ),
    );
    await sys(() => queue.enqueue({ type: 'probe.t', workspaceId: WS_B }));
    await sys(() => queue.enqueueSystem({ type: 'probe.t', workspaceId: null }));
    const seen: (string | null)[] = [];
    for (let i = 0; i < 8; i++) {
      const job = await sys(() => queue.claim('w', ['interactive'], ['probe.t']));
      seen.push(job ? job.workspaceId : 'none');
    }
    expect(seen[0]).toBeNull(); // the system lane goes first
    expect(seen).toContain(WS_B);
    expect(seen.filter((w) => w === WS_A)).toHaveLength(4); // capped while its jobs run
    expect(seen.slice(-2)).toEqual(['none', 'none']);
    await sys(() => mongo.connection.collection('jobs').deleteMany({ type: 'probe.t' }));
  });

  it('only claims the job types it is asked for (several runners share the collection)', async () => {
    const queue = new JobQueue(mongo.connection);
    await sys(() => queue.enqueue({ type: 'other.module', workspaceId: WS_A }));
    expect(await sys(() => queue.claim('w', ['interactive'], ['mine.only']))).toBeNull();
  });

  it('retries with backoff, dead-letters after maxAttempts, fences lost leases, and replays', async () => {
    const clock = new ManualClock();
    const queue = new JobQueue(mongo.connection, {
      clock,
      retry: { baseMs: 1_000, capMs: 1_000 },
      leaseMs: 5_000,
    });
    const runner = new JobRunner(queue, silentLogger, { pollMs: 20 });
    let calls = 0;
    runner.register('flaky.t', () => {
      calls++;
      return Promise.reject(new Error('boom'));
    });
    runner.register('perm.t', () => Promise.reject(new PermanentJobError('bad payload')));
    runner.start();
    try {
      await sys(() =>
        queue.enqueue({
          type: 'flaky.t',
          workspaceId: WS_A,
          maxAttempts: 2,
          idempotencyKey: 'k-flaky',
        }),
      );
      await sys(() =>
        queue.enqueue({ type: 'perm.t', workspaceId: WS_A, idempotencyKey: 'k-perm' }),
      );
      const get = (k: string) => sys(() => queue.findByKey(k, WS_A));
      await waitFor(
        async () =>
          (await get('k-flaky'))?.attempts === 1 && (await get('k-flaky'))?.status === 'queued',
      );
      await waitFor(async () => (await get('k-perm'))?.status === 'dead');
      clock.advance(1_100);
      await waitFor(async () => (await get('k-flaky'))?.status === 'dead');
      expect(calls).toBe(2);
      expect((await get('k-flaky'))?.lastError).toContain('boom');
      // Duplicate enqueue of a key is a no-op; replay puts the dead job back.
      await sys(() =>
        queue.enqueue({ type: 'flaky.t', workspaceId: WS_A, idempotencyKey: 'k-flaky' }),
      );
      expect(await sys(() => queue.model.countDocuments({ idempotencyKey: 'k-flaky' }))).toBe(1);
      expect(await sys(() => queue.requeue('k-flaky', WS_A))).toBe(true);
      await waitFor(() => Promise.resolve(calls === 3));
    } finally {
      await runner.stop();
    }
    // Fencing: a worker whose lease was reclaimed cannot complete the job.
    await sys(() =>
      queue.enqueue({ type: 'fence.t', workspaceId: WS_B, idempotencyKey: 'k-fence' }),
    );
    const claimed = await sys(() => queue.claim('w-old', ['interactive'], ['fence.t']));
    if (!claimed) throw new Error('fixture: nothing claimed');
    clock.advance(6_000);
    expect(await sys(() => queue.reclaimExpired())).toBeGreaterThanOrEqual(1);
    const again = await sys(() => queue.claim('w-new', ['interactive'], ['fence.t']));
    expect(again?.lockedBy).toBe('w-new');
    await expect(sys(() => queue.complete(claimed))).rejects.toThrow(/lease lost/);
  });

  it('a burst of notification fan-outs never delays mail: the notify lane has its own slot', async () => {
    // Production shape: 2 slots, 1 reserved for interactive work, plus the notify slot.
    const queue = new JobQueue(mongo.connection);
    const runner = new JobRunner(queue, silentLogger, { pollMs: 20, concurrency: 2 });
    const order: string[] = [];
    let runningNotify = 0;
    let maxNotify = 0;
    runner.register('lane.fanout', async () => {
      order.push('fanout');
      runningNotify++;
      maxNotify = Math.max(maxNotify, runningNotify);
      await new Promise((r) => setTimeout(r, 10));
      runningNotify--;
    });
    runner.register('lane.mail', () => {
      order.push('mail');
      return Promise.resolve();
    });
    const now = new Date();
    await sys(() =>
      queue.model.insertMany(
        Array.from({ length: 300 }, (_, i) => ({
          type: 'lane.fanout',
          priorityClass: 'notify',
          workspaceId: WS_A,
          payload: {},
          status: 'queued',
          runAt: new Date(now.getTime() - 60_000 + i),
          attempts: 0,
          maxAttempts: 3,
          idempotencyKey: `lane:${String(i)}`,
          createdAt: now,
          updatedAt: now,
        })),
      ),
    );
    runner.start();
    try {
      await waitFor(() => Promise.resolve(order.length >= 5));
      // Queued after hundreds of fan-outs of the same workspace, and still the next job to start.
      const before = order.length;
      await sys(() => queue.enqueue({ type: 'lane.mail', workspaceId: WS_A }));
      await waitFor(() => Promise.resolve(order.includes('mail')));
      expect(order.indexOf('mail') - before).toBeLessThanOrEqual(1);
      const left = await sys(() =>
        queue.model.countDocuments({ type: 'lane.fanout', status: 'queued' }),
      );
      expect(left).toBeGreaterThan(200);
      // The notify lane is bounded to its slot: fan-outs never take the mail slots.
      expect(maxNotify).toBe(1);
    } finally {
      await runner.stop();
      await sys(() => queue.model.deleteMany({ type: op({ $in: ['lane.fanout', 'lane.mail'] }) }));
    }
  });
});
