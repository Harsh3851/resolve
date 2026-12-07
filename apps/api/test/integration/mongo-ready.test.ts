import { readinessResponseSchema } from '@resolve/shared';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createMongo,
  MongoStartupError,
  mongoReadiness,
  type MongoHandle,
} from '../../src/infra/mongo/connection.js';
import { createMysql, mysqlReadiness, type MysqlDb } from '../../src/infra/mysql/db.js';
import { mysqlTestConfig, MYSQL_SKIP_REASON } from '../helpers/mysql-env.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import { buildTestApp, silentLogger } from '../helpers/test-app.js';

let replSet: MongoMemoryReplSet;
let mongo: MongoHandle;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  mongo = createMongo({ uri: replSet.getUri('resolve_it'), autoIndex: true, logger: silentLogger });
  await mongo.connect();
});

afterAll(async () => {
  await mongo.close();
  await replSet.stop();
});

/**
 * Starts a stopped memory replica set again. mongodb-memory-server re-applies the old config with
 * a forced replSetReconfig as soon as mongod listens; now and then mongod is still updating its
 * configuration at that moment and answers ConfigurationInProgress. The library then stops the
 * server and gives up, so the start is tried again. Any other failure is thrown at once.
 */
async function restart(probe: MongoMemoryReplSet): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await probe.start();
      return;
    } catch (err) {
      const transient = (err as { codeName?: unknown }).codeName === 'ConfigurationInProgress';
      if (!transient || attempt >= 3) throw err;
    }
  }
}

describe('Mongo (mongodb-memory-server replica set)', () => {
  it('retries until the server comes up, and close() stops a pending retry loop (L5)', async () => {
    const probe = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const uri = probe.getUri('retry');
    await probe.stop({ doCleanup: false });
    const handle = createMongo({
      uri,
      autoIndex: false,
      logger: silentLogger,
      serverSelectionTimeoutMs: 300,
      maxBackoffMs: 200,
    });
    const connecting = handle.connect();
    await new Promise((r) => setTimeout(r, 800));
    expect(handle.connection.readyState).not.toBe(1);
    await restart(probe);
    await connecting;
    await expect(
      mongoReadiness(handle.connection).check(new AbortController().signal),
    ).resolves.toBeUndefined();
    await handle.close();
    await probe.stop();

    const never = createMongo({
      uri: 'mongodb://127.0.0.1:1/x',
      autoIndex: false,
      logger: silentLogger,
      serverSelectionTimeoutMs: 200,
    });
    const loop = never.connect();
    await new Promise((r) => setTimeout(r, 300));
    await never.close();
    await expect(loop).resolves.toBeUndefined();
  });

  it('gives up after the startup deadline with a clear error instead of retrying forever', async () => {
    const handle = createMongo({
      uri: 'mongodb://app:secret-pw@127.0.0.1:1/x?replicaSet=rs0',
      autoIndex: false,
      logger: silentLogger,
      serverSelectionTimeoutMs: 200,
      maxBackoffMs: 200,
      connectDeadlineMs: 1_500,
    });
    const started = Date.now();
    const err = await handle.connect().catch((e: unknown) => e);
    const elapsed = Date.now() - started;
    expect(err).toBeInstanceOf(MongoStartupError);
    expect((err as Error).message).toMatch(
      /^mongo did not connect within 1500 ms \(\d+ attempts, last error: Mongo(ose)?ServerSelectionError\)/,
    );
    // Never the credentials of the URI (the message is mailed by the startup alert).
    expect((err as Error).message).not.toContain('secret-pw');
    expect(elapsed).toBeLessThan(1_500 + 1_000);
    expect(handle.connection.readyState).not.toBe(1);
    await handle.close();

    // Within the deadline a late server is still picked up (the deadline is not a timeout per try).
    const probe = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const uri = probe.getUri('late');
    await probe.stop({ doCleanup: false });
    const late = createMongo({
      uri,
      autoIndex: false,
      logger: silentLogger,
      serverSelectionTimeoutMs: 300,
      maxBackoffMs: 200,
      connectDeadlineMs: 30_000,
    });
    const connecting = late.connect();
    await new Promise((r) => setTimeout(r, 600));
    await restart(probe);
    await expect(connecting).resolves.toBeUndefined();
    await late.close();
    await probe.stop();
  });

  it('connects to a replica set (needed for change streams and transactions)', async () => {
    const hello = (await mongo.connection.db?.admin().command({ hello: 1 })) as {
      setName?: string;
    };
    expect(hello.setName).toBeTruthy();
    await expect(
      mongoReadiness(mongo.connection).check(new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it('strips $-operators from user-supplied filters (sanitizeFilter)', async () => {
    const Model = mongo.connection.model(
      'SanitizeProbe',
      new (await import('mongoose')).Schema({ workspaceId: String, secret: String }),
    );
    await runAsSystem('test fixture', () =>
      Model.create([
        { workspaceId: 'ws_a', secret: 'a' },
        { workspaceId: 'ws_b', secret: 'b' },
      ]),
    );
    // Even in system scope (no tenancy plugin check), an operator smuggled in as a value
    // is wrapped in $eq by sanitizeFilter and fails to cast instead of matching ws_b.
    const attackerInput: unknown = { $ne: 'ws_a' };
    await expect(
      runAsSystem('test probe', () => Model.find({ workspaceId: attackerInput }).lean()),
    ).rejects.toThrow();
  });

  it('reports down while the connection is not open', async () => {
    const pending = createMongo({
      uri: replSet.getUri('x'),
      autoIndex: false,
      logger: silentLogger,
    });
    await expect(
      mongoReadiness(pending.connection).check(new AbortController().signal),
    ).rejects.toThrow(/not connected/);
    await pending.close();
  });
});

const mysqlCfg = mysqlTestConfig();
if (!mysqlCfg) console.warn(MYSQL_SKIP_REASON); // eslint-disable-line no-console

describe.skipIf(!mysqlCfg)('GET /ready against real MySQL + Mongo', () => {
  let mysql: MysqlDb;
  beforeAll(() => {
    if (!mysqlCfg) throw new Error(MYSQL_SKIP_REASON);
    mysql = createMysql(mysqlCfg);
  });
  afterAll(async () => {
    await mysql.destroy();
  });

  it('is ready when both stores are reachable', async () => {
    const app = buildTestApp(
      { readiness: [mysqlReadiness(mysql), mongoReadiness(mongo.connection)] },
      { readinessTimeoutMs: 3_000 },
    );
    const res = await request(app).get('/ready').expect(200);
    const body = readinessResponseSchema.parse(res.body);
    expect(body.checks['mysql']?.status).toBe('up');
    expect(body.checks['mongo']?.status).toBe('up');
  });

  it('is not ready (503) when MySQL rejects the credentials', async () => {
    if (!mysqlCfg) return;
    const bad = createMysql({ ...mysqlCfg, password: `${mysqlCfg.password}-wrong` });
    try {
      const app = buildTestApp(
        { readiness: [mysqlReadiness(bad), mongoReadiness(mongo.connection)] },
        { readinessTimeoutMs: 3_000 },
      );
      const res = await request(app).get('/ready').expect(503);
      expect(readinessResponseSchema.parse(res.body).checks['mysql']?.status).toBe('down');
      expect(res.text).not.toMatch(/Access denied|resolve@/);
    } finally {
      await bad.destroy();
    }
  });
});
