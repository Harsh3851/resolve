import { test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { type Db, MongoClient } from 'mongodb';
import { type Connection, createConnection } from 'mysql2/promise';
import { EXTERNAL } from './app.js';

/**
 * Test-only fixture for the private e2e schema (never the shared dev data): confirms a new
 * account's email directly, so tests do not depend on the platform's verification-mail
 * budget (30 per hour across all new accounts), which a full run exceeds. That made
 * tests wait for mails that were never sent (Phase 3 web review M6). The emailed-link flow
 * itself is still covered by auth-flows.spec.ts.
 */
const DATABASE = process.env['E2E_MYSQL_DATABASE'] ?? 'resolve_test_web';

function env(): Record<string, string> {
  const vars: Record<string, string> = {};
  try {
    const raw = readFileSync(new URL('../../../.env', import.meta.url), 'utf8');
    for (const line of raw.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m?.[1]) vars[m[1]] = (m[2] ?? '').replace(/^["']|["']$/g, '');
    }
  } catch {
    // No .env: rely on the process environment.
  }
  return { ...vars, ...(process.env as Record<string, string>) };
}

/**
 * Runs `fn` on a connection to the private e2e schema; undefined when there is no direct database
 * access (an external stack, E2E_VERIFY_BY_MAIL=1, or no MySQL user configured).
 */
async function withTestMysql<T>(fn: (db: Connection) => Promise<T>): Promise<T | undefined> {
  if (EXTERNAL || process.env['E2E_VERIFY_BY_MAIL'] === '1') return undefined;
  const e = env();
  if (!e['MYSQL_USER']) return undefined;
  if (!DATABASE.startsWith('resolve_test')) throw new Error(`refusing to use ${DATABASE}`);
  const db = await createConnection({
    host: e['MYSQL_HOST'] ?? '127.0.0.1',
    port: Number(e['MYSQL_PORT'] ?? 3306),
    user: e['MYSQL_USER'],
    password: e['MYSQL_PASSWORD'] ?? '',
    database: DATABASE,
  });
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** How long a sign-up may take to be written before the helper gives up. */
const ACCOUNT_WRITE_TIMEOUT_MS = 15_000;

/**
 * Waits until a sign-up has been written. `POST /auth/signup` answers 202 before the account
 * exists: the lookup, the writes and the mail run in the background so that neither the body nor
 * the timing says whether the email was already registered (ARCHITECTURE 5, "Sign-up"). A test
 * that signs in or confirms the address straight after the 202 therefore races that write. The
 * user row is committed together with the workspace, so once it is visible the account is whole.
 * Returns false when there is no direct database access; throws when the account does not appear
 * in time (the background sign-up failed: see the API log).
 */
export async function waitForAccountInTestDatabase(
  email: string,
  timeoutMs = ACCOUNT_WRITE_TIMEOUT_MS,
): Promise<boolean> {
  const found = await withTestMysql(async (db) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const [rows] = await db.execute('SELECT 1 FROM users WHERE email = ? LIMIT 1', [
        email.toLowerCase(),
      ]);
      if ((rows as unknown[]).length > 0) return true;
      if (Date.now() >= deadline) {
        throw new Error(
          `sign-up of ${email} was not written within ${String(timeoutMs)} ms (see the API log)`,
        );
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  return found === true;
}

/**
 * Marks the account verified; false when there is no direct database access (external stack).
 * Call it after waitForAccountInTestDatabase: an account that is not written yet is not updated.
 */
export async function markVerifiedInTestDatabase(email: string): Promise<boolean> {
  const updated = await withTestMysql(async (db) => {
    const [result] = await db.execute(
      'UPDATE users SET email_verified_at = NOW(3) WHERE email = ? AND email_verified_at IS NULL',
      [email.toLowerCase()],
    );
    return (result as { affectedRows: number }).affectedRows === 1;
  });
  return updated === true;
}

/**
 * Clears the platform's new-account verification-mail counters in the private e2e Mongo,
 * for the tests that exercise the real emailed link. The 30-per-hour cap is shared by every
 * new account, so earlier runs within the hour would otherwise make those tests fail. The cap
 * itself is covered by the API tests. External stacks skip the calling test: the emailed link
 * can only be read from the dev mail outbox.
 */
export async function resetVerificationMailBudget(): Promise<void> {
  test.skip(
    EXTERNAL,
    'reads the emailed link from the dev mail outbox; runs in the dev-servers e2e job',
  );
  await withTestMongo(async (db) => {
    await db.collection<{ _id: string }>('quota_counters').deleteMany({ _id: /^mail:newacct:/ });
  });
}

/** Runs `fn` against the private e2e Mongo database (refuses anything else). */
export async function withTestMongo<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const port = process.env['E2E_MONGO_PORT'] ?? '27218';
  const uri =
    process.env['MONGO_URI'] ??
    `mongodb://127.0.0.1:${port}/resolve_e2e_web?replicaSet=rs0&directConnection=true`;
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.startsWith('resolve_e2e')) {
      throw new Error(`refusing to touch ${db.databaseName}`);
    }
    return await fn(db);
  } finally {
    await client.close();
  }
}
