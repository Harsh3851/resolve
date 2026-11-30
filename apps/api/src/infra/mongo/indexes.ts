import mongoose, { type Connection, type Model } from 'mongoose';

/**
 * Resolves once `connection` is connected. `connection.asPromise()` is not enough: before
 * `openUri` has been called it resolves at once (there is no initial connection yet), and DDL then
 * fails on an undefined `connection.db` (startup race found on the live preview, 30-11-2026).
 */
export function whenConnected(connection: Connection): Promise<void> {
  if (connection.readyState === mongoose.ConnectionStates.connected && connection.db) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    connection.once('connected', () => {
      resolve();
    });
  });
}

/**
 * Creates the collections and indexes of `models` if missing (never drops anything). Production
 * runs with autoIndex off, so unique indexes the code relies on for idempotency (Message-ID,
 * ticket numbers, event seq) are ensured explicitly; creating collections up front also keeps
 * DDL out of the first multi-document transactions.
 */
export async function ensureIndexes(
  connection: Connection,
  models: readonly Model<never>[],
): Promise<void> {
  await whenConnected(connection);
  for (const model of models) {
    try {
      await model.createCollection();
    } catch (err) {
      // 48 NamespaceExists: created concurrently by another instance or by autoIndex.
      if ((err as { code?: unknown }).code !== 48) throw err;
    }
    await model.createIndexes();
  }
}
