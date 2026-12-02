#!/usr/bin/env node
/*
 * Encrypted logical backup of both production databases (docs/DEPLOY.md section 8), run from a
 * laptop. Atlas M0 has no backups and TiDB Starter's are not downloadable, so this is the copy
 * that survives losing an account.
 *
 *   BACKUP_PASSPHRASE=... node --env-file=.env.production scripts/backup.mjs [options]
 *
 * Reads MONGO_URI and MYSQL_HOST/PORT/DATABASE/SSL_MODE/SSL_CA plus the DDL user
 * MIGRATION_MYSQL_USER/PASSWORD (it can read every table, migration bookkeeping included;
 * falls back to MYSQL_USER/PASSWORD) from the environment, and BACKUP_PASSPHRASE (>= 20 chars,
 * from your password manager; never stored in the repository or the env file).
 *
 * Writes <dir>/resolve-<UTC timestamp>/ (mode 700):
 *   tidb.sql.gz.enc     mysqldump (single transaction, consistent snapshot), gzip, AES-256-GCM
 *   mongo.archive.enc   mongodump --archive --gzip, AES-256-GCM
 *   counts.json.enc     row/document counts before and after each dump (restore verification)
 *   manifest.json       sizes and SHA-256 of the files above, tool versions (no secrets)
 * then verifies every file: decrypts it (GCM tag: complete and unmodified), checks that the SQL
 * dump ran to its end and that the archive is a mongodump archive. The monthly restore drill
 * (scripts/restore.mjs) proves the rest.
 *
 * Options:
 *   --dir=<path>     output directory (default $BACKUP_DIR or ~/resolve-backups)
 *   --keep=<n>       keep the newest n backups in that directory, delete older ones (default 8)
 *   --skip-mongo / --skip-mysql
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import {
  bracket,
  INSTALL_HINTS,
  log,
  mongoConfigFile,
  mongoCounts,
  mongoDatabase,
  mysqlConnect,
  mysqlCounts,
  mysqlDefaultsFile,
  mysqlSettings,
  requireBinary,
  run,
  secretDir,
} from './lib/backup-common.mjs';
import { decryptStream, encryptStream, passphraseFrom } from './lib/backup-crypto.mjs';

const opt = (name) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? undefined;
const flag = (name) => process.argv.includes(`--${name}`);

const SQL_COMPLETE = /-- Dump completed on /;

async function sha256(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** Decrypts a file to a sink and returns the plaintext's last bytes (GCM tag checked). */
async function decryptTo(path, passphrase, transforms, sink) {
  await pipeline(createReadStream(path), decryptStream(passphrase), ...transforms, sink);
}

function tailCollector(bytes) {
  let tail = Buffer.alloc(0);
  const sink = new Writable({
    write(chunk, _enc, cb) {
      tail = Buffer.concat([tail, chunk]).subarray(-bytes);
      cb();
    },
  });
  return { sink, tail: () => tail.toString('utf8') };
}

async function dumpMysql(dir, out, passphrase) {
  const settings = mysqlSettings(process.env);
  const version = requireBinary('mysqldump', INSTALL_HINTS.mysql);
  const conn = await mysqlConnect(settings);
  try {
    const before = await mysqlCounts(conn);
    const cnf = await mysqlDefaultsFile(dir, settings);
    // Built before spawning: Node discards a child's unread stdout once it exits.
    const encrypt = await encryptStream(passphrase);
    const { child, exited } = run('mysqldump', [
      `--defaults-extra-file=${cnf}`,
      '--single-transaction', // consistent snapshot without locking (TiDB and MySQL)
      '--quick',
      '--skip-lock-tables',
      '--no-tablespaces', // no PROCESS privilege needed
      '--column-statistics=0', // TiDB and MySQL 5.7 lack COLUMN_STATISTICS
      '--set-gtid-purged=OFF', // TiDB has no GTIDs; restores into any server
      '--hex-blob',
      '--skip-routines', // the schema has none; needs no extra privilege
      '--default-character-set=utf8mb4',
      settings.database, // no CREATE DATABASE/USE: restorable under another name
    ]);
    const file = join(out, 'tidb.sql.gz.enc');
    await Promise.all([
      pipeline(
        child.stdout,
        createGzip({ level: 9 }),
        encrypt,
        createWriteStream(file, { mode: 0o600 }),
      ),
      exited,
    ]);
    const after = await mysqlCounts(conn);
    return {
      file: 'tidb.sql.gz.enc',
      version,
      source: { host: settings.host, database: settings.database, user: settings.user },
      counts: bracket(before, after),
    };
  } finally {
    await conn.end();
  }
}

async function dumpMongo(dir, out, passphrase) {
  const uri = process.env.MONGO_URI?.trim();
  if (!uri) throw new Error('MONGO_URI is required');
  const { db, host } = mongoDatabase(uri, 'MONGO_URI');
  const version = requireBinary('mongodump', INSTALL_HINTS.mongo);
  const before = await mongoCounts(uri);
  const config = await mongoConfigFile(dir, uri);
  const encrypt = await encryptStream(passphrase);
  const { child, exited } = run('mongodump', [
    `--config=${config}`,
    '--archive',
    '--gzip',
    '--quiet',
  ]);
  const file = join(out, 'mongo.archive.enc');
  await Promise.all([
    pipeline(child.stdout, encrypt, createWriteStream(file, { mode: 0o600 })),
    exited,
  ]);
  const after = await mongoCounts(uri);
  return {
    file: 'mongo.archive.enc',
    version,
    source: { host, database: db },
    counts: bracket(before, after),
  };
}

async function verifyMysql(out, passphrase) {
  const t = tailCollector(256);
  await decryptTo(join(out, 'tidb.sql.gz.enc'), passphrase, [createGunzip()], t.sink);
  if (!SQL_COMPLETE.test(t.tail())) throw new Error('verify: the SQL dump is incomplete');
}

/** mongodump archive magic number (little-endian 0x8199e26d). */
const ARCHIVE_MAGIC = Buffer.from([0x6d, 0xe2, 0x99, 0x81]);

/**
 * Decrypts and gunzips the whole archive (the GCM tag proves it is complete and unmodified, the
 * gzip trailer that it was fully written) and checks the mongodump archive magic number. Parsing the collections needs a server (mongorestore --dryRun still
 * connects), so that part is the restore drill's job (scripts/restore.mjs).
 */
async function verifyMongo(out, passphrase) {
  let head = Buffer.alloc(0);
  let bytes = 0;
  await decryptTo(
    join(out, 'mongo.archive.enc'),
    passphrase,
    [createGunzip()], // --archive --gzip compresses the whole archive stream
    new Writable({
      write(chunk, _enc, cb) {
        if (head.length < 4) head = Buffer.concat([head, chunk]).subarray(0, 4);
        bytes += chunk.length;
        cb();
      },
    }),
  );
  if (!head.equals(ARCHIVE_MAGIC) || bytes < 8) {
    throw new Error('verify: the Mongo archive is not a mongodump archive');
  }
}

async function prune(base, keep) {
  const dirs = (await readdir(base, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && /^resolve-\d{8}T\d{6}Z$/.test(d.name))
    .map((d) => d.name)
    .sort();
  for (const name of dirs.slice(0, Math.max(0, dirs.length - keep))) {
    await rm(join(base, name), { recursive: true, force: true });
    log(`pruned ${name}`);
  }
}

async function main() {
  const passphrase = passphraseFrom(process.env);
  const base = resolve(opt('dir') ?? process.env.BACKUP_DIR ?? join(homedir(), 'resolve-backups'));
  const keep = Number(opt('keep') ?? 8);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a positive integer');
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const out = join(base, `resolve-${stamp}`);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const secrets = await secretDir();
  const parts = {};
  try {
    if (!flag('skip-mysql')) {
      log('dumping MySQL/TiDB ...');
      parts.mysql = await dumpMysql(secrets.dir, out, passphrase);
    }
    if (!flag('skip-mongo')) {
      log('dumping MongoDB ...');
      parts.mongo = await dumpMongo(secrets.dir, out, passphrase);
    }
    if (!parts.mysql && !parts.mongo) throw new Error('nothing to back up');
    const counts = Object.fromEntries(Object.entries(parts).map(([k, p]) => [k, p.counts]));
    await pipeline(
      Readable.from([Buffer.from(JSON.stringify(counts, null, 2))]),
      await encryptStream(passphrase),
      createWriteStream(join(out, 'counts.json.enc'), { mode: 0o600 }),
    );
    log('verifying ...');
    if (parts.mysql) await verifyMysql(out, passphrase);
    if (parts.mongo) await verifyMongo(out, passphrase);
    const files = {};
    for (const name of [...Object.values(parts).map((p) => p.file), 'counts.json.enc']) {
      const path = join(out, name);
      files[name] = { bytes: (await stat(path)).size, sha256: await sha256(path) };
    }
    const manifest = {
      format: 1,
      createdAt: new Date().toISOString(),
      encryption:
        'AES-256-GCM, scrypt(N=2^17,r=8,p=1) key from BACKUP_PASSPHRASE (scripts/lib/backup-crypto.mjs)',
      ...Object.fromEntries(
        Object.entries(parts).map(([k, p]) => [
          k,
          { file: p.file, tool: p.version, source: p.source },
        ]),
      ),
      files,
    };
    await writeFile(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
    });
    await prune(base, keep);
    log(`backup verified: ${out}`);
    process.stdout.write(`${out}\n`);
  } catch (err) {
    // Never leave a half-written backup that looks complete.
    await rm(out, { recursive: true, force: true });
    throw err;
  } finally {
    await secrets.cleanup();
  }
}

main().catch((err) => {
  log(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
