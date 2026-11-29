import type { Kysely, Transaction } from 'kysely';
import type { Database } from './db.js';

interface MysqlError {
  code?: unknown;
  errno?: unknown;
  sqlMessage?: unknown;
}

const asMysql = (err: unknown): MysqlError => (typeof err === 'object' && err !== null ? err : {});

/** True for a unique-key violation, optionally on a specific key (e.g. `uq_users_email`). */
export function isDuplicateKey(err: unknown, keyName?: string): boolean {
  const e = asMysql(err);
  if (e.code !== 'ER_DUP_ENTRY' && e.errno !== 1062) return false;
  return (
    keyName === undefined || (typeof e.sqlMessage === 'string' && e.sqlMessage.includes(keyName))
  );
}

/** Deadlock (MySQL 1213) or TiDB optimistic write conflict (9007): safe to retry the whole transaction. */
function isRetryable(err: unknown): boolean {
  const e = asMysql(err);
  return e.errno === 1213 || e.errno === 9007 || e.code === 'ER_LOCK_DEADLOCK';
}

/** Runs `fn` in a transaction, retrying a few times when the database aborts it as a deadlock. */
export async function withTransaction<T>(
  db: Kysely<Database>,
  fn: (trx: Transaction<Database>) => Promise<T>,
  attempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction().execute(fn);
    } catch (err) {
      if (attempt >= attempts || !isRetryable(err)) throw err;
      await new Promise((r) => setTimeout(r, 10 * attempt + Math.random() * 20));
    }
  }
}
