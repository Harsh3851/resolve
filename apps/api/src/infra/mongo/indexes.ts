import type { Connection, Model } from 'mongoose';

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
  await connection.asPromise();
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
