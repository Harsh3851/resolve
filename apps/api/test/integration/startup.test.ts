import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMysql } from '../../src/infra/mysql/db.js';
import { migrations } from '../../src/infra/mysql/migrations/index.js';
import { createMigrator, migrateToLatest } from '../../src/infra/mysql/migrator.js';
import { mysqlTestConfig, MYSQL_SKIP_REASON } from '../helpers/mysql-env.js';

/**
 * Boots the real entrypoint (src/main.ts) in production mode against a fresh Mongo. Regression
 * test for the live-preview race (30-11-2026): the server listened and the job runner polled
 * before Mongo had connected, so collection/index creation failed and the unique idempotency
 * indexes were never built (production runs with autoIndex off).
 */
const mysqlCfg = mysqlTestConfig();
const MAIN = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
const API_DIR = fileURLToPath(new URL('../..', import.meta.url));
const PROXY_SECRET = 'p'.repeat(40);

let replSet: MongoMemoryReplSet;
let child: ChildProcess | undefined;

/** The replica set URI with the root credentials. */
function mongoUri(): string {
  const url = new URL(replSet.getUri('resolve_startup'));
  url.username = 'app';
  url.password = 'startup-pw';
  url.searchParams.set('authSource', 'admin');
  return url.toString();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('no port'));
      });
    });
  });
}

beforeAll(async () => {
  if (!mysqlCfg) return;
  const db = createMysql(mysqlCfg);
  await migrateToLatest(createMigrator(db, migrations));
  await db.destroy();
  // Production refuses a Mongo URI without credentials, so the replica set runs with auth.
  replSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger',
      auth: { enable: true, customRootName: 'app', customRootPwd: 'startup-pw' },
    },
  });
}, 120_000);

afterAll(async () => {
  child?.kill('SIGKILL');
  if (mysqlCfg) await replSet.stop();
});

describe.skipIf(!mysqlCfg)('startup order (real entrypoint)', () => {
  it('connects, creates every collection and index, then listens; /ready only after that', async () => {
    if (!mysqlCfg) throw new Error(MYSQL_SKIP_REASON);
    const port = await freePort();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      ENV_FILE: '/dev/null',
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      HOST: '127.0.0.1',
      PORT: String(port),
      MYSQL_HOST: mysqlCfg.host,
      MYSQL_PORT: String(mysqlCfg.port),
      MYSQL_USER: mysqlCfg.user,
      MYSQL_PASSWORD: mysqlCfg.password,
      MYSQL_DATABASE: mysqlCfg.database,
      MYSQL_SSL_MODE: 'disabled',
      MYSQL_ALLOW_PLAINTEXT: 'true',
      MONGO_URI: mongoUri(),
      MONGO_ALLOW_PLAINTEXT: 'true',
      CORS_ORIGINS: 'https://app.example.com',
      APP_BASE_URL: 'https://app.example.com',
      TRUST_PROXY: '1',
      PROXY_SHARED_SECRET: PROXY_SECRET,
      ACCESS_TOKEN_SECRET: 'a'.repeat(40),
      CSRF_SECRET: 'b'.repeat(40),
      MAIL_TRANSPORT: 'smtp',
      SMTP_USER: 'support@example.com',
      SMTP_PASSWORD: 'app-password',
      MAIL_FROM: 'Resolve <support@example.com>',
      ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
    };
    const proc = spawn(process.execPath, ['--import', 'tsx', MAIN], {
      cwd: API_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    const lines: { level: number; msg: string; time: number }[] = [];
    const raw: string[] = [];
    let buffer = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        raw.push(line);
        try {
          lines.push(JSON.parse(line) as { level: number; msg: string; time: number });
        } catch {
          // not a log line
        }
      }
    });
    proc.stderr.on('data', (chunk: Buffer) => raw.push(chunk.toString('utf8')));

    const started = Date.now();
    while (!lines.some((l) => l.msg === 'resolve-api listening')) {
      if (proc.exitCode !== null) throw new Error(`exited early:\n${raw.join('\n')}`);
      if (Date.now() - started > 60_000) throw new Error(`no listen:\n${raw.join('\n')}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    // Order: Mongo connected before listening; nothing at error level or above.
    const msgs = lines.map((l) => l.msg);
    expect(msgs.indexOf('mongo connected')).toBeGreaterThanOrEqual(0);
    expect(msgs.indexOf('mongo connected')).toBeLessThan(msgs.indexOf('resolve-api listening'));
    expect(lines.filter((l) => l.level >= 50)).toEqual([]);

    const ready = await fetch(`http://127.0.0.1:${String(port)}/ready`, {
      headers: { 'x-resolve-proxy-secret': PROXY_SECRET },
    });
    expect(ready.status).toBe(200);

    // The indexes the code relies on exist although autoIndex is off in production.
    const client = await mongoose.mongo.MongoClient.connect(mongoUri());
    try {
      const db = client.db('resolve_startup');
      const names = async (c: string) => {
        const indexes = (await db.collection(c).listIndexes().toArray()) as {
          key: Record<string, unknown>;
          unique?: boolean;
        }[];
        return indexes.map((x) => ({
          key: Object.keys(x.key).join(','),
          unique: x.unique === true,
        }));
      };
      expect(await names('inbound_receipts')).toContainEqual({
        key: 'workspaceId,providerMessageId',
        unique: true,
      });
      expect((await names('jobs')).length).toBeGreaterThan(1);
      expect((await names('events')).some((i) => i.unique)).toBe(true);
      const collections = (await db.listCollections().toArray()).map((c) => c.name);
      expect(collections).toEqual(
        expect.arrayContaining(['tickets', 'messages', 'inbound_quarantine', 'kb_documents']),
      );
    } finally {
      await client.close();
    }

    const exited = new Promise<number | null>((resolve) => proc.once('exit', resolve));
    proc.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(lines.filter((l) => l.level >= 50)).toEqual([]);
  }, 120_000);
});
