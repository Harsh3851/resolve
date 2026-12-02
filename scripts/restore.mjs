#!/usr/bin/env node
/*
 * Restores a backup made by scripts/backup.mjs into SCRATCH databases and verifies the row and
 * document counts (docs/DEPLOY.md section 8, restore drill). It never overwrites data: both
 * targets must be empty, and a target that is the backup's own source database is refused.
 *
 *   BACKUP_PASSPHRASE=... node --env-file=<restore env file> scripts/restore.mjs <backup dir> \
 *     [--skip-mongo] [--skip-mysql]
 *
 * Targets (environment):
 *   RESTORE_MYSQL_HOST, RESTORE_MYSQL_PORT, RESTORE_MYSQL_USER, RESTORE_MYSQL_PASSWORD,
 *   RESTORE_MYSQL_DATABASE (must exist and be empty), RESTORE_MYSQL_SSL_MODE/_SSL_CA (TiDB:
 *   verify-identity / system)
 *   RESTORE_MONGO_URI (names the target database, e.g. mongodb://127.0.0.1:27017/resolve_drill)
 *
 * A real disaster recovery is the same command against a NEW empty TiDB database and Atlas
 * database; point the API at them afterwards (MYSQL_DATABASE / MONGO_URI on Render).
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { MongoClient } from 'mongodb';
import {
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
import { decryptStream, passphraseFrom } from './lib/backup-crypto.mjs';

const flag = (name) => process.argv.includes(`--${name}`);

async function readCounts(dir, passphrase) {
  const chunks = [];
  await pipeline(
    createReadStream(join(dir, 'counts.json.enc')),
    decryptStream(passphrase),
    new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk);
        cb();
      },
    }),
  );
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Restored counts must lie between the counts taken just before and just after the dump (equal
 * when nothing was written meanwhile); the dump is a snapshot from inside that window.
 */
function compare(label, expected, actual) {
  const rows = [];
  let ok = true;
  for (const name of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
    const [before, after] = expected[name] ?? [0, 0];
    const got = actual[name] ?? 0;
    const pass = got >= Math.min(before, after) && got <= Math.max(before, after);
    ok &&= pass;
    const want = before === after ? String(before) : `${String(before)}..${String(after)}`;
    rows.push(
      `  ${pass ? 'ok  ' : 'FAIL'} ${label}.${name}: restored ${String(got)}, expected ${want}`,
    );
  }
  log(rows.join('\n'));
  return ok;
}

async function restoreMysql(dir, manifest, passphrase, secrets, expected) {
  requireBinary('mysql', INSTALL_HINTS.mysql);
  const target = mysqlSettings(process.env, 'RESTORE_');
  const source = manifest.mysql.source;
  if (target.host === source.host && target.database === source.database) {
    throw new Error(
      'RESTORE_MYSQL_* points at the backup source database; restore into a scratch database',
    );
  }
  const conn = await mysqlConnect(target);
  try {
    const existing = await mysqlCounts(conn);
    if (Object.keys(existing).length > 0) {
      throw new Error(
        `RESTORE_MYSQL_DATABASE ${target.database} is not empty; use an empty scratch database`,
      );
    }
    const cnf = await mysqlDefaultsFile(secrets.dir, target);
    const { child, exited } = run(
      'mysql',
      [`--defaults-extra-file=${cnf}`, '--binary-mode', target.database],
      {
        stdin: true,
      },
    );
    child.stdout.resume();
    await Promise.all([
      pipeline(
        createReadStream(join(dir, manifest.mysql.file)),
        decryptStream(passphrase),
        createGunzip(),
        child.stdin,
      ),
      exited,
    ]);
    return compare('mysql', expected, await mysqlCounts(conn));
  } finally {
    await conn.end();
  }
}

async function restoreMongo(dir, manifest, passphrase, secrets, expected) {
  requireBinary('mongorestore', INSTALL_HINTS.mongo);
  const uri = process.env.RESTORE_MONGO_URI?.trim();
  if (!uri) throw new Error('RESTORE_MONGO_URI is required');
  const target = mongoDatabase(uri, 'RESTORE_MONGO_URI');
  const source = manifest.mongo.source;
  if (target.host === source.host && target.db === source.database) {
    throw new Error(
      'RESTORE_MONGO_URI points at the backup source database; restore into a scratch database',
    );
  }
  const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 15_000 });
  try {
    const existing = await client.db().listCollections({}, { nameOnly: true }).toArray();
    if (existing.some((c) => !c.name.startsWith('system.'))) {
      throw new Error(
        `RESTORE_MONGO_URI database ${target.db} is not empty; use an empty scratch database`,
      );
    }
  } finally {
    await client.close();
  }
  const config = await mongoConfigFile(secrets.dir, uri);
  const { child, exited } = run(
    'mongorestore',
    [
      `--config=${config}`,
      '--archive',
      '--gzip',
      `--nsInclude=${source.database}.*`,
      `--nsFrom=${source.database}.*`,
      `--nsTo=${target.db}.*`,
      '--quiet',
    ],
    { stdin: true },
  );
  child.stdout.resume();
  await Promise.all([
    pipeline(
      createReadStream(join(dir, manifest.mongo.file)),
      decryptStream(passphrase),
      child.stdin,
    ),
    exited,
  ]);
  return compare('mongo', expected, await mongoCounts(uri));
}

/**
 * A file named by the manifest: a plain name inside the backup directory (no path separator,
 * no `..`, not absolute), so a tampered manifest cannot make restore read files elsewhere.
 */
function backupFile(name) {
  if (
    typeof name !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) ||
    name.includes('..')
  ) {
    throw new Error(
      `the manifest names an invalid file: ${JSON.stringify(String(name)).slice(0, 80)}`,
    );
  }
  return name;
}

async function main() {
  const dirArg = process.argv.slice(2).find((a) => !a.startsWith('--'));
  if (!dirArg)
    throw new Error('usage: scripts/restore.mjs <backup dir> [--skip-mongo] [--skip-mysql]');
  const dir = resolve(dirArg);
  const passphrase = passphraseFrom(process.env);
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  if (manifest.format !== 1)
    throw new Error(`unsupported backup format ${String(manifest.format)}`);
  // Names first: every file restore touches is a plain name listed (and hashed) in `files`.
  const listed = new Set(Object.keys(manifest.files ?? {}).map(backupFile));
  for (const part of [manifest.mysql, manifest.mongo].filter(Boolean)) {
    if (!listed.has(backupFile(part.file))) {
      throw new Error(`${String(part.file)} is not listed in the manifest's files`);
    }
  }
  // Hashes next: a damaged or swapped file fails before anything is restored.
  for (const [name, { sha256 }] of Object.entries(manifest.files ?? {})) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(join(dir, name)), hash);
    if (hash.digest('hex') !== sha256) throw new Error(`${name} does not match its manifest hash`);
  }
  const counts = await readCounts(dir, passphrase);
  // Authenticate every file completely BEFORE streaming it into a database: GCM checks its tag
  // only at the end, and plaintext must never be written to disk.
  for (const part of [manifest.mysql, manifest.mongo].filter(Boolean)) {
    await pipeline(
      createReadStream(join(dir, part.file)),
      decryptStream(passphrase),
      new Writable({ write: (_chunk, _enc, cb) => cb() }),
    );
  }
  const secrets = await secretDir();
  let ok = true;
  try {
    if (manifest.mysql && !flag('skip-mysql')) {
      log('restoring MySQL/TiDB ...');
      ok = (await restoreMysql(dir, manifest, passphrase, secrets, counts.mysql)) && ok;
    }
    if (manifest.mongo && !flag('skip-mongo')) {
      log('restoring MongoDB ...');
      ok = (await restoreMongo(dir, manifest, passphrase, secrets, counts.mongo)) && ok;
    }
  } finally {
    await secrets.cleanup();
  }
  if (!ok) throw new Error('restored counts do not match the backup');
  log('restore verified');
}

main().catch((err) => {
  log(`restore failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
