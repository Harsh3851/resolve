import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mysqlTestConfig } from '../helpers/mysql-env.js';

/*
 * Backup and restore drill (docs/DEPLOY.md section 8): scripts/backup.mjs dumps the test MySQL
 * database and a throwaway Mongo, encrypted; scripts/restore.mjs restores both into empty
 * scratch databases and checks the counts. Needs the MySQL client tools and MongoDB Database
 * Tools on PATH (DEPLOY.md lists the installs); without them the suite is skipped and says why.
 */

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const PASS = 'integration backup passphrase 0001';
const mysqlCfg = mysqlTestConfig();
const missing = ['mysqldump', 'mysql', 'mongodump', 'mongorestore'].filter(
  (bin) => spawnSync(bin, ['--version']).status !== 0,
);
const skipReason = !mysqlCfg
  ? 'MySQL test database not configured'
  : missing.length > 0
    ? `missing on PATH: ${missing.join(', ')} (MySQL client tools, MongoDB Database Tools)`
    : null;

let mongod: MongoMemoryServer;
let work = '';
const scratch = `resolve_test_bkr${String(process.pid)}`;

function runScript(
  script: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function admin() {
  if (!mysqlCfg) throw new Error('no mysql');
  return mysql.createConnection({
    host: mysqlCfg.host,
    port: mysqlCfg.port,
    user: mysqlCfg.user,
    password: mysqlCfg.password,
    database: mysqlCfg.database,
  });
}

beforeAll(async () => {
  if (skipReason) return;
  work = await mkdtemp(join(tmpdir(), 'resolve-backup-it-'));
  mongod = await MongoMemoryServer.create();
  const conn = await admin();
  try {
    await conn.query('DROP TABLE IF EXISTS backup_probe');
    await conn.query(
      'CREATE TABLE backup_probe (id INT PRIMARY KEY, b VARBINARY(16) NULL, t TEXT CHARACTER SET utf8mb4)',
    );
    await conn.query('INSERT INTO backup_probe VALUES (1, 0x00ff10, ?), (2, NULL, ?)', [
      'héllo "quoted" \\ ünï 🎉',
      'two',
    ]);
    await conn.query(`DROP DATABASE IF EXISTS \`${scratch}\``);
    await conn.query(`CREATE DATABASE \`${scratch}\``);
  } finally {
    await conn.end();
  }
  const m = await mongoose.mongo.MongoClient.connect(mongod.getUri('resolve_bk_src'));
  try {
    await m
      .db()
      .collection('tickets')
      .insertMany(Array.from({ length: 50 }, (_, i) => ({ n: i, subject: `t${String(i)}` })));
    await m.db().collection('messages').insertOne({ text: 'ünï' });
  } finally {
    await m.close();
  }
}, 120_000);

afterAll(async () => {
  if (skipReason) return;
  const conn = await admin();
  await conn.query('DROP TABLE IF EXISTS backup_probe');
  await conn.query(`DROP DATABASE IF EXISTS \`${scratch}\``);
  await conn.end();
  await mongod.stop();
  await rm(work, { recursive: true, force: true });
});

describe.skipIf(skipReason !== null)(
  `backup and restore scripts${skipReason ? ` (skipped: ${skipReason})` : ''}`,
  () => {
    it('backs up both databases encrypted, then restores them into scratch databases with matching counts', async () => {
      if (!mysqlCfg) throw new Error('no mysql');
      const source = {
        MYSQL_HOST: mysqlCfg.host,
        MYSQL_PORT: String(mysqlCfg.port),
        MYSQL_USER: mysqlCfg.user,
        MYSQL_PASSWORD: mysqlCfg.password,
        MYSQL_DATABASE: mysqlCfg.database,
        MONGO_URI: mongod.getUri('resolve_bk_src'),
        BACKUP_PASSPHRASE: PASS,
      };
      const backup = await runScript('scripts/backup.mjs', [`--dir=${work}`, '--keep=1'], source);
      expect(backup.stderr).toContain('backup verified');
      expect(backup.code).toBe(0);
      const dir = backup.stdout.trim();
      expect((await readdir(dir)).sort()).toEqual([
        'counts.json.enc',
        'manifest.json',
        'mongo.archive.enc',
        'tidb.sql.gz.enc',
      ]);
      // Nothing readable at rest: no row data or credentials in any file.
      for (const f of await readdir(dir)) {
        const bytes = await readFile(join(dir, f));
        expect(bytes.includes('héllo')).toBe(false);
        expect(mysqlCfg.password && bytes.includes(mysqlCfg.password)).toBeFalsy();
      }

      const target = {
        RESTORE_MYSQL_HOST: mysqlCfg.host,
        RESTORE_MYSQL_PORT: String(mysqlCfg.port),
        RESTORE_MYSQL_USER: mysqlCfg.user,
        RESTORE_MYSQL_PASSWORD: mysqlCfg.password,
        RESTORE_MYSQL_DATABASE: scratch,
        RESTORE_MONGO_URI: mongod.getUri('resolve_bk_restore'),
        BACKUP_PASSPHRASE: PASS,
      };
      const restore = await runScript('scripts/restore.mjs', [dir], target);
      expect(restore.stderr).toContain('restore verified');
      expect(restore.stderr).toMatch(/ok {3}mysql\.backup_probe: restored 2, expected 2/);
      expect(restore.stderr).toMatch(/ok {3}mongo\.tickets: restored 50, expected 50/);
      expect(restore.code).toBe(0);
      const conn = await admin();
      try {
        const [rows] = await conn.query(
          `SELECT id, HEX(b) AS b, t FROM \`${scratch}\`.backup_probe ORDER BY id`,
        );
        expect(rows).toEqual([
          { id: 1, b: '00FF10', t: 'héllo "quoted" \\ ünï 🎉' },
          { id: 2, b: null, t: 'two' },
        ]);
      } finally {
        await conn.end();
      }

      // Never over existing data, never into the source, never with the wrong passphrase.
      const again = await runScript('scripts/restore.mjs', [dir, '--skip-mongo'], target);
      expect(again.code).toBe(1);
      expect(again.stderr).toContain('is not empty');
      const intoSource = await runScript('scripts/restore.mjs', [dir, '--skip-mysql'], {
        ...target,
        RESTORE_MONGO_URI: mongod.getUri('resolve_bk_src'),
      });
      expect(intoSource.code).toBe(1);
      expect(intoSource.stderr).toContain('points at the backup source');
      const wrong = await runScript('scripts/restore.mjs', [dir], {
        ...target,
        RESTORE_MONGO_URI: mongod.getUri('resolve_bk_other'),
        BACKUP_PASSPHRASE: `${PASS}-wrong`,
      });
      expect(wrong.code).toBe(1);
      expect(wrong.stderr).toContain('failed authentication');

      // A modified file is refused before anything is restored.
      const manifestPath = join(dir, 'manifest.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
      await writeFile(join(dir, 'mongo.archive.enc'), Buffer.from('tampered'));
      const tampered = await runScript('scripts/restore.mjs', [dir, '--skip-mysql'], {
        ...target,
        RESTORE_MONGO_URI: mongod.getUri('resolve_bk_other2'),
      });
      expect(tampered.code).toBe(1);
      expect(tampered.stderr).toContain('does not match its manifest hash');
      expect(manifest['format']).toBe(1);
    }, 180_000);

    it('refuses to run without a strong passphrase, and leaves no partial backup on failure', async () => {
      const weak = await runScript('scripts/backup.mjs', [`--dir=${work}/weak`], {
        BACKUP_PASSPHRASE: 'short',
      });
      expect(weak.code).toBe(1);
      expect(weak.stderr).toContain('at least 20 characters');
      const broken = await runScript(
        'scripts/backup.mjs',
        [`--dir=${work}/broken`, '--skip-mysql'],
        {
          BACKUP_PASSPHRASE: PASS,
          MONGO_URI: 'mongodb://127.0.0.1:1/resolve?serverSelectionTimeoutMS=500',
        },
      );
      expect(broken.code).toBe(1);
      expect(await readdir(join(work, 'broken'))).toEqual([]);
    }, 60_000);
  },
);
