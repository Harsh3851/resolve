/*
 * Shared helpers of scripts/backup.mjs and scripts/restore.mjs (docs/DEPLOY.md section 8).
 * Credentials never appear on a command line (visible in `ps`): mysqldump/mysql read a 0600
 * defaults file, mongodump/mongorestore a 0600 YAML config, both in a private temp directory
 * that is removed afterwards.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { MongoClient } from 'mongodb';

/** CA bundles of common systems, for MYSQL_SSL_CA=system with the mysql command-line tools. */
const SYSTEM_CA_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt', // Debian, Ubuntu
  '/etc/pki/tls/certs/ca-bundle.crt', // Fedora, RHEL
  '/etc/ssl/cert.pem', // macOS, Alpine
  '/opt/homebrew/etc/ca-certificates/cert.pem',
];

export function log(message) {
  process.stderr.write(`${message}\n`);
}

export function requireBinary(name, installHint) {
  const r = spawnSync(name, ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new Error(`${name} not found on PATH. ${installHint}`);
  }
  return (r.stdout || r.stderr).split('\n')[0]?.trim() ?? name;
}

export const INSTALL_HINTS = {
  mysql:
    'Install the MySQL 8 client tools (Ubuntu: sudo apt install mysql-client; macOS: brew install mysql-client).',
  mongo:
    'Install MongoDB Database Tools 100.x (https://www.mongodb.com/try/download/database-tools; Ubuntu: the .deb or the tarball, macOS: brew install mongodb-database-tools).',
};

/** A private temp directory for credential files; `cleanup()` removes it. */
export async function secretDir() {
  const dir = await mkdtemp(join(tmpdir(), 'resolve-backup-'));
  await chmod(dir, 0o700);
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * MySQL connection settings from environment variables with a prefix ('' for the API's own
 * names, 'RESTORE_' for a restore target). Backups prefer the migration user, which can read
 * every table including the migration bookkeeping (the API user cannot, RS-M4).
 */
export function mysqlSettings(env, prefix = '') {
  const get = (k) => env[`${prefix}${k}`]?.trim() || undefined;
  const user =
    (prefix === '' ? get('MIGRATION_MYSQL_USER') : undefined) ?? get('MYSQL_USER') ?? undefined;
  const password =
    (prefix === '' && get('MIGRATION_MYSQL_USER') ? get('MIGRATION_MYSQL_PASSWORD') : undefined) ??
    get('MYSQL_PASSWORD') ??
    '';
  const settings = {
    host: get('MYSQL_HOST'),
    port: Number(get('MYSQL_PORT') ?? 3306),
    user,
    password,
    database: get('MYSQL_DATABASE'),
    sslMode: get('MYSQL_SSL_MODE') ?? 'disabled',
    sslCa: get('MYSQL_SSL_CA') ?? 'system',
  };
  for (const k of ['host', 'user', 'database']) {
    if (!settings[k]) throw new Error(`${prefix}MYSQL_${k.toUpperCase()} is required`);
  }
  if (!/^[A-Za-z0-9_]+$/.test(settings.database)) {
    throw new Error(`${prefix}MYSQL_DATABASE must be letters, digits and underscores`);
  }
  if (!['disabled', 'required', 'verify-identity', 'verify-full'].includes(settings.sslMode)) {
    throw new Error(`${prefix}MYSQL_SSL_MODE is invalid`);
  }
  return settings;
}

function caPath(settings) {
  if (settings.sslCa !== 'system') return settings.sslCa;
  const found = SYSTEM_CA_BUNDLES.find((p) => existsSync(p));
  if (!found) throw new Error('no system CA bundle found; set MYSQL_SSL_CA to a CA file');
  return found;
}

/**
 * A password as a double-quoted option-file value: MySQL option files unescape \\, \", \n and
 * \r inside values, so a password with quotes, backslashes or line breaks round-trips and
 * cannot start a new option line. NUL cannot be represented and is refused.
 */
export function optionFileValue(value) {
  if (value.includes('\0')) throw new Error('MySQL passwords containing NUL are not supported');
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

/** A [client] defaults file for mysqldump/mysql (first argument: --defaults-extra-file=...). */
export async function mysqlDefaultsFile(dir, settings) {
  const verify = settings.sslMode === 'verify-identity' || settings.sslMode === 'verify-full';
  for (const k of ['host', 'user']) {
    // Unquoted values: a control character could end the line and inject another option.
    if ([...settings[k]].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) {
      throw new Error(`MYSQL_${k.toUpperCase()} contains a control character`);
    }
  }
  const lines = [
    '[client]',
    `host=${settings.host}`,
    `port=${String(settings.port)}`,
    `user=${settings.user}`,
    `password=${optionFileValue(settings.password)}`,
    `ssl-mode=${verify ? 'VERIFY_IDENTITY' : settings.sslMode === 'required' ? 'REQUIRED' : 'DISABLED'}`,
    ...(verify ? [`ssl-ca=${caPath(settings)}`] : []),
  ];
  const file = join(dir, 'mysql.cnf');
  await writeFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  return file;
}

export async function mysqlConnect(settings) {
  const verify = settings.sslMode === 'verify-identity' || settings.sslMode === 'verify-full';
  return mysql.createConnection({
    host: settings.host,
    port: settings.port,
    user: settings.user,
    password: settings.password,
    database: settings.database,
    ...(verify
      ? {
          ssl:
            settings.sslCa === 'system'
              ? { rejectUnauthorized: true }
              : { ca: await readFile(settings.sslCa), rejectUnauthorized: true },
        }
      : settings.sslMode === 'required'
        ? { ssl: { rejectUnauthorized: false } }
        : {}),
  });
}

/** Row count of every base table of the connection's database. */
export async function mysqlCounts(conn) {
  const [tables] = await conn.query(
    "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  const out = {};
  for (const { t } of tables) {
    const [[row]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${t.replace(/`/g, '``')}\``);
    out[t] = Number(row.n);
  }
  return out;
}

/** The database name of a mongodb URI (required: backups and restores name it explicitly). */
export function mongoDatabase(uri, label) {
  let url;
  try {
    url = new URL(uri);
  } catch {
    throw new Error(`${label} must be a mongodb:// or mongodb+srv:// URI`);
  }
  if (!/^mongodb(\+srv)?:$/.test(url.protocol)) {
    throw new Error(`${label} must be a mongodb:// or mongodb+srv:// URI`);
  }
  const db = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_-]+$/.test(db))
    throw new Error(`${label} must name the database (…/resolve?…)`);
  return { db, host: url.hostname };
}

/** A mongodump/mongorestore YAML config holding the URI (keeps the password off `ps`). */
export async function mongoConfigFile(dir, uri) {
  const file = join(dir, 'mongo.yaml');
  await writeFile(file, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
  return file;
}

/** Document count of every collection of the URI's database. */
export async function mongoCounts(uri) {
  const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 15_000 });
  try {
    const db = client.db();
    const names = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map((c) => c.name)
      .filter((n) => !n.startsWith('system.'))
      .sort();
    const out = {};
    for (const n of names) out[n] = await db.collection(n).countDocuments({});
    return out;
  } finally {
    await client.close();
  }
}

/**
 * Runs a command; returns the child and a promise of its exit. Its stderr is kept (bounded) for
 * the error message. Attach a reader to stdout synchronously: Node discards a child's unread
 * stdout when it exits.
 */
export function run(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr = (stderr + c.toString()).slice(-4_000);
  });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`${cmd} exited with ${String(code)}: ${stderr.trim().slice(-1_000)}`));
    });
  });
  return { child, exited };
}

/** For the before/after bracket: every name with [before, after] counts. */
export function bracket(before, after) {
  const out = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    out[k] = [before[k] ?? 0, after[k] ?? 0];
  }
  return out;
}
