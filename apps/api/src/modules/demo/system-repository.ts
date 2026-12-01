/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import { Schema, type Connection, type Model } from 'mongoose';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { ticketingModels } from '../../infra/mongo/models/ticketing.js';
import { counterModel } from '../../infra/mongo/outbox.js';
import { markSystemSchema } from '../../infra/mongo/tenancy-plugin.js';
import { op } from '../../infra/mongo/trusted.js';
import type { MysqlDb } from '../../infra/mysql/db.js';
import { runAsSystem } from '../../infra/tenancy/context.js';
import { DEMO_EMAIL_DOMAIN } from './config.js';

/*
 * Cross-tenant data of the demo module (system collections, ADR-0007): the registry of demo
 * sessions (slots, expiry, budgets), the cache of fixture vectors, and the platform-wide
 * cleanup steps of a purge (per-workspace counters and quota keys, orphaned demo accounts).
 * Nothing here holds tenant content; every per-workspace document is deleted by the tenant
 * repository inside that workspace's scope.
 */

export type DemoSessionStatus = 'provisioning' | 'active' | 'deleting' | 'purged';

export interface DemoSessionDoc {
  /** Session id (ULID): also part of every demo account address. */
  _id: string;
  /** Concurrency slot 0..maxConcurrent-1 (unique while set); released by the first purge pass. */
  slot: number | null;
  status: DemoSessionStatus;
  /** Not named `workspaceId`: this is a system collection, not a tenant one. */
  demoWorkspaceId: string | null;
  ownerUserId: string | null;
  visitorUserId: string | null;
  /** Every account created for the demo (owner, teammate, visitor). */
  userIds: string[];
  /** Hash of the client prefix that created it (abuse investigation, never the address). */
  clientKey: string;
  createdAt: Date;
  expiresAt: Date;
  liveAiCalls: number;
  recordedAiCalls: number;
  writes: number;
  kbWrites: number;
  aiExhaustedAt: Date | null;
  seedMs: number | null;
  purgeLockedUntil: Date | null;
  purgedAt: Date | null;
  attempts: number;
  lastError: string | null;
}

const sessionSchema = markSystemSchema(
  new Schema<DemoSessionDoc>(
    {
      _id: { type: String, required: true },
      slot: { type: Number, default: null },
      status: {
        type: String,
        enum: ['provisioning', 'active', 'deleting', 'purged'],
        required: true,
      },
      demoWorkspaceId: { type: String, default: null },
      ownerUserId: { type: String, default: null },
      visitorUserId: { type: String, default: null },
      userIds: { type: [String], default: [] },
      clientKey: { type: String, required: true },
      createdAt: { type: Date, required: true },
      expiresAt: { type: Date, required: true },
      liveAiCalls: { type: Number, default: 0 },
      recordedAiCalls: { type: Number, default: 0 },
      writes: { type: Number, default: 0 },
      kbWrites: { type: Number, default: 0 },
      aiExhaustedAt: { type: Date, default: null },
      seedMs: { type: Number, default: null },
      purgeLockedUntil: { type: Date, default: null },
      purgedAt: { type: Date, default: null },
      attempts: { type: Number, default: 0 },
      lastError: { type: String, default: null },
    },
    { collection: 'demo_sessions', versionKey: false, minimize: false },
  ),
);
// The global concurrency cap: a slot can be held by one session only, so parallel creations can
// never exceed it (atomic on the unique index, no read-then-write race).
sessionSchema.index(
  { slot: 1 },
  { unique: true, partialFilterExpression: { slot: { $type: 'number' } } },
);
sessionSchema.index({ demoWorkspaceId: 1 });
sessionSchema.index({ userIds: 1 });
sessionSchema.index({ status: 1, expiresAt: 1 });

export interface FixtureVectorDoc {
  /** `<embedding model>:<chunk hash>`. */
  _id: string;
  embedding: Buffer;
  createdAt: Date;
}

const vectorSchema = markSystemSchema(
  new Schema<FixtureVectorDoc>(
    {
      _id: { type: String, required: true },
      embedding: { type: Buffer, required: true },
      createdAt: { type: Date, required: true },
    },
    { collection: 'demo_fixture_vectors', versionKey: false },
  ),
);

function model<T>(connection: Connection, name: string, schema: Schema<T>): Model<T> {
  return (connection.models[name] as Model<T> | undefined) ?? connection.model<T>(name, schema);
}

export function demoSessionModel(connection: Connection): Model<DemoSessionDoc> {
  return model(connection, 'DemoSession', sessionSchema);
}

export function fixtureVectorModel(connection: Connection): Model<FixtureVectorDoc> {
  return model(connection, 'DemoFixtureVector', vectorSchema);
}

/** A lean Buffer path comes back as BSON Binary; its bytes are in `.buffer`. */
function binaryBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  const inner = (value as { buffer?: unknown } | null)?.buffer;
  if (inner instanceof Uint8Array) return inner;
  throw new Error('fixture vector is not binary data');
}

const isDuplicate = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;

export class DemoSystemRepository {
  readonly sessions: Model<DemoSessionDoc>;
  readonly vectors: Model<FixtureVectorDoc>;

  constructor(
    private readonly connection: Connection,
    private readonly db: MysqlDb,
  ) {
    this.sessions = demoSessionModel(connection);
    this.vectors = fixtureVectorModel(connection);
  }

  ensureIndexes(): Promise<void> {
    return ensureIndexes(this.connection, [
      this.sessions as unknown as Model<never>,
      this.vectors as unknown as Model<never>,
    ]);
  }

  // ---------------------------------------------------------------- registry

  /**
   * Inserts the session holding a free slot. Slots in use are read first and the free ones are
   * tried in random order; a concurrent winner of the same slot makes the insert fail on the
   * unique index and the next one is tried. Returns false when every slot is taken.
   */
  async claimSlot(
    doc: Omit<DemoSessionDoc, 'slot'>,
    maxConcurrent: number,
    random: () => number = Math.random,
  ): Promise<boolean> {
    for (let round = 0; round < 3; round++) {
      const used = new Set(
        (
          await this.sessions
            .find({ slot: op({ $type: 'number' }) }, { slot: 1 })
            .lean<{ slot: number }[]>()
            .exec()
        ).map((d) => d.slot),
      );
      const free = [...Array(maxConcurrent).keys()].filter((s) => !used.has(s));
      if (free.length === 0) return false;
      // Random order, so parallel creations rarely race for the same slot.
      const order = free
        .map((slot) => ({ slot, key: random() }))
        .sort((a, b) => a.key - b.key)
        .map((e) => e.slot);
      for (const slot of order) {
        try {
          await this.sessions.create([{ ...doc, slot }]);
          return true;
        } catch (err) {
          if (!isDuplicate(err)) throw err;
          // Slot taken meanwhile (or the session id exists: a retry of the same session).
          if (await this.sessions.exists({ _id: doc._id })) return true;
        }
      }
    }
    return false;
  }

  /** The earliest expiry among sessions holding a slot (Retry-After at capacity). */
  async earliestExpiry(): Promise<Date | null> {
    const doc = await this.sessions
      .findOne({ slot: op({ $type: 'number' }) }, { expiresAt: 1 })
      .sort({ expiresAt: 1 })
      .lean<{ expiresAt: Date }>()
      .exec();
    return doc?.expiresAt ?? null;
  }

  find(id: string): Promise<DemoSessionDoc | null> {
    return this.sessions.findById(id).lean<DemoSessionDoc>().exec();
  }

  byWorkspace(workspaceId: string): Promise<DemoSessionDoc | null> {
    return this.sessions.findOne({ demoWorkspaceId: workspaceId }).lean<DemoSessionDoc>().exec();
  }

  byUser(userId: string): Promise<DemoSessionDoc | null> {
    return this.sessions.findOne({ userIds: userId }).lean<DemoSessionDoc>().exec();
  }

  async update(id: string, set: Partial<DemoSessionDoc>): Promise<void> {
    await this.sessions.updateOne({ _id: id }, { $set: set }).exec();
  }

  /**
   * Takes one unit of a per-demo counter if it is below `limit` (atomic conditional increment on
   * the session document). False when the budget is used up or the session is not active.
   */
  async take(
    id: string,
    field: 'liveAiCalls' | 'writes' | 'kbWrites',
    limit: number,
  ): Promise<boolean> {
    const res = await this.sessions
      .updateOne(
        { _id: id, status: 'active', [field]: op({ $lt: limit }) },
        { $inc: { [field]: 1 } },
      )
      .exec();
    return res.modifiedCount === 1;
  }

  async give(id: string, field: 'liveAiCalls' | 'writes' | 'kbWrites'): Promise<void> {
    await this.sessions
      .updateOne({ _id: id, [field]: op({ $gt: 0 }) }, { $inc: { [field]: -1 } })
      .exec();
  }

  /** Counts one recorded response; true when it is the first (the budget just ran out). */
  async countRecorded(id: string, now: Date): Promise<boolean> {
    await this.sessions.updateOne({ _id: id }, { $inc: { recordedAiCalls: 1 } }).exec();
    const first = await this.sessions
      .updateOne({ _id: id, aiExhaustedAt: null }, { $set: { aiExhaustedAt: now } })
      .exec();
    return first.modifiedCount === 1;
  }

  /**
   * Claims a purge (expiry job and sweeper may race): the session moves to `deleting` with a
   * lease. Returns the session, or null when another purge holds the lease.
   */
  async claimPurge(id: string, now: Date, leaseMs: number): Promise<DemoSessionDoc | null> {
    return this.sessions
      .findOneAndUpdate(
        {
          _id: id,
          $or: [{ purgeLockedUntil: null }, { purgeLockedUntil: op({ $lt: now }) }],
        },
        {
          $set: {
            status: 'deleting',
            purgeLockedUntil: new Date(now.getTime() + leaseMs),
          },
          $inc: { attempts: 1 },
        },
        { new: true },
      )
      .lean<DemoSessionDoc>()
      .exec();
  }

  /** First pass done: the slot is free again; a tombstone stays for the final pass. */
  async markPurged(id: string, now: Date): Promise<void> {
    await this.sessions
      .updateOne(
        { _id: id },
        {
          $set: {
            status: 'purged',
            slot: null,
            purgedAt: now,
            purgeLockedUntil: null,
            lastError: null,
          },
        },
      )
      .exec();
  }

  async releaseLease(id: string, error: string): Promise<void> {
    await this.sessions
      .updateOne({ _id: id }, { $set: { purgeLockedUntil: null, lastError: error.slice(0, 300) } })
      .exec();
  }

  async remove(id: string): Promise<void> {
    await this.sessions.deleteOne({ _id: id }).exec();
  }

  /** Sessions the sweeper must act on: expired, stuck in provisioning, or due a final pass. */
  async due(now: Date, staleProvisioningMs: number, finalPassDelayMs: number, limit = 50) {
    const [expired, stale, tombstones] = await Promise.all([
      this.sessions
        .find({ status: op({ $in: ['active', 'deleting'] }), expiresAt: op({ $lte: now }) })
        .limit(limit)
        .lean<DemoSessionDoc[]>()
        .exec(),
      this.sessions
        .find({
          status: 'provisioning',
          createdAt: op({ $lte: new Date(now.getTime() - staleProvisioningMs) }),
        })
        .limit(limit)
        .lean<DemoSessionDoc[]>()
        .exec(),
      this.sessions
        .find({
          status: 'purged',
          purgedAt: op({ $lte: new Date(now.getTime() - finalPassDelayMs) }),
        })
        .limit(limit)
        .lean<DemoSessionDoc[]>()
        .exec(),
    ]);
    return { expired, stale, tombstones };
  }

  // ---------------------------------------------------------------- fixture vectors

  async vectorsFor(keys: readonly string[]): Promise<Map<string, Buffer>> {
    if (keys.length === 0) return new Map();
    const rows = await this.vectors
      .find({ _id: op({ $in: [...keys] }) })
      .lean<FixtureVectorDoc[]>()
      .exec();
    return new Map(rows.map((r) => [r._id, Buffer.from(binaryBytes(r.embedding))]));
  }

  async saveVectors(entries: readonly { key: string; embedding: Buffer }[], now: Date) {
    if (entries.length === 0) return;
    await this.vectors.bulkWrite(
      entries.map((e) => ({
        updateOne: {
          filter: { _id: e.key },
          update: { $setOnInsert: { embedding: e.embedding, createdAt: now } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }

  // ---------------------------------------------------------------- platform-wide cleanup

  /**
   * Deletes the workspace's entries in system collections keyed by it: sequence counters
   * (`<ws>:events`, `<ws>:tickets`), durable quota counters whose key names it (AI shares,
   * widget and mail caps) and quarantined inbound mail routed to it. The workspace id is a ULID, so it is safe inside a regex.
   */
  async deleteWorkspaceKeys(workspaceId: string): Promise<void> {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(workspaceId)) throw new Error('not a workspace id');
    await runAsSystem('demo purge: counters and quota keys of a demo workspace', async () => {
      await counterModel(this.connection)
        .deleteMany({ _id: op({ $regex: `^${workspaceId}:` }) })
        .exec();
      const quotas = this.connection.models['QuotaCounter'] as Model<{ _id: string }> | undefined;
      await quotas?.deleteMany({ _id: op({ $regex: workspaceId }) }).exec();
      // Held inbound mail routed to the workspace (a demo has no channel, but stay complete).
      await ticketingModels(this.connection)
        .quarantine.deleteMany({ routedWorkspaceId: workspaceId })
        .exec();
    });
  }

  /**
   * Demo accounts in MySQL (orphan sweep): every account on the reserved demo domain. Their
   * addresses name the session, so an account whose session is gone can always be purged.
   */
  async demoAccounts(limit = 200): Promise<{ id: string; email: string }[]> {
    return this.db
      .selectFrom('users')
      .select(['users.id', 'users.email'])
      .where('users.email', 'like', `%@${DEMO_EMAIL_DOMAIN}`)
      .limit(limit)
      .execute();
  }
}
