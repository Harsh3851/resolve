import mongoose, { Schema, type Connection, type Model } from 'mongoose';
import { windowEnd, windowKey, type QuotaStore } from '../quota/quota-store.js';
import { markSystemSchema } from './tenancy-plugin.js';

interface QuotaDoc {
  _id: string;
  count: number;
  expiresAt: Date;
}

const schema = markSystemSchema(
  new Schema<QuotaDoc>(
    { _id: String, count: Number, expiresAt: Date },
    { collection: 'quota_counters', versionKey: false },
  ),
);
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * Server-built comparison operators. The global `sanitizeFilter` would otherwise wrap them in
 * `$eq` (it protects user input); these values are numbers chosen by this module.
 */
const lessThan = (n: number): unknown => mongoose.trusted({ $lt: n });
const greaterThan = (n: number): unknown => mongoose.trusted({ $gt: n });

const isDuplicate = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;

/**
 * Mongo-backed QuotaStore: one document per (key, window) with an atomic `$inc` and a TTL
 * index, so counters are shared by every instance and expire on their own. System
 * collection (keys are global: recipients, accounts, workspaces); system schemas carry no tenant
 * hooks, so no system scope is needed.
 */
export function createMongoQuotaStore(connection: Connection): QuotaStore {
  const model: Model<QuotaDoc> =
    (connection.models['QuotaCounter'] as Model<QuotaDoc> | undefined) ??
    connection.model<QuotaDoc>('QuotaCounter', schema);
  const valid = (doc: QuotaDoc | null, now: number) =>
    doc !== null && doc.expiresAt.getTime() > now ? doc : null;

  const upsertInc = async (id: string, expiresAt: Date, n = 1): Promise<number> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const doc = await model
          .findOneAndUpdate(
            { _id: id },
            { $inc: { count: n }, $setOnInsert: { expiresAt } },
            { upsert: true, new: true },
          )
          .lean();
        return doc.count;
      } catch (err) {
        // Two first hits racing on the same new document: the loser retries as an update.
        if (!isDuplicate(err) || attempt >= 2) throw err;
      }
    }
  };

  /**
   * Conditional increment: the `count < limit` predicate is part of the update filter, so the
   * check and the increment are one atomic document operation. A missing window document is
   * created by the upsert; if the document exists and is full, the filter misses and the
   * upsert's insert collides on _id (E11000), which means "full". Two first hits racing on a
   * new window collide the same way, so the loser retries once as a plain conditional update.
   */
  const reserve = async (id: string, limit: number, expiresAt: Date): Promise<boolean> => {
    if (limit <= 0) return false;
    try {
      await model.findOneAndUpdate(
        { _id: id, count: lessThan(limit) },
        { $inc: { count: 1 }, $setOnInsert: { expiresAt } },
        { upsert: true, new: true },
      );
      return true;
    } catch (err) {
      if (!isDuplicate(err)) throw err;
      const r = await model.updateOne({ _id: id, count: lessThan(limit) }, { $inc: { count: 1 } });
      return r.modifiedCount === 1;
    }
  };

  return {
    reserve(key, windowMs, limit, now = Date.now()) {
      return reserve(windowKey(key, windowMs, now), limit, windowEnd(windowMs, now));
    },
    async take(key, windowMs, n, limit, now = Date.now()) {
      const units = Math.max(0, Math.round(n));
      if (units > limit) return false;
      const id = windowKey(key, windowMs, now);
      // Same shape as reserve(): the predicate `count <= limit - n` is part of the filter.
      try {
        await model.findOneAndUpdate(
          { _id: id, count: lessThan(limit - units + 1) },
          { $inc: { count: units }, $setOnInsert: { expiresAt: windowEnd(windowMs, now) } },
          { upsert: true, new: true },
        );
        return true;
      } catch (err) {
        if (!isDuplicate(err)) throw err;
        const r = await model.updateOne(
          { _id: id, count: lessThan(limit - units + 1) },
          { $inc: { count: units } },
        );
        return r.modifiedCount === 1;
      }
    },
    async give(key, windowMs, n, now = Date.now()) {
      const units = Math.max(0, Math.round(n));
      if (units === 0) return;
      // Pipeline update: clamps at zero in one atomic operation.
      await model.updateOne({ _id: windowKey(key, windowMs, now) }, [
        { $set: { count: { $max: [0, { $subtract: ['$count', units] }] } } },
      ]);
    },
    async refund(key, windowMs, now = Date.now()) {
      await model.updateOne(
        { _id: windowKey(key, windowMs, now), count: greaterThan(0) },
        { $inc: { count: -1 } },
      );
    },
    hit(key, windowMs, now = Date.now()) {
      return upsertInc(windowKey(key, windowMs, now), windowEnd(windowMs, now));
    },
    add(key, windowMs, n, now = Date.now()) {
      return upsertInc(
        windowKey(key, windowMs, now),
        windowEnd(windowMs, now),
        Math.max(0, Math.round(n)),
      );
    },
    async peek(key, windowMs, now = Date.now()) {
      const doc = await model.findOne({ _id: windowKey(key, windowMs, now) }).lean();
      return valid(doc, now)?.count ?? 0;
    },
    async mark(key, ttlMs, now = Date.now()) {
      await model.updateOne(
        { _id: `mark:${key}` },
        { $set: { count: 1, expiresAt: new Date(now + ttlMs) } },
        { upsert: true },
      );
    },
    async has(key, now = Date.now()) {
      const doc = await model.findOne({ _id: `mark:${key}` }).lean();
      return valid(doc, now) !== null;
    },
  };
}
