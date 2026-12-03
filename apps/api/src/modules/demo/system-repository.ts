/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import { Schema, type Connection, type Model } from 'mongoose';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { ticketingModels } from '../../infra/mongo/models/ticketing.js';
import { counterModel } from '../../infra/mongo/outbox.js';
import { markSystemSchema } from '../../infra/mongo/tenancy-plugin.js';
import { op } from '../../infra/mongo/trusted.js';
import type { MysqlDb } from '../../infra/mysql/db.js';
import { storageOwnerUsageModel, storageUsageModel } from '../../infra/storage/storage-quota.js';
import { runAsSystem } from '../../infra/tenancy/context.js';
import { kbPlatformSystemRepository } from '../kb/system-repository.js';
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
  /** Hash of the client's network (IPv6 /48, IPv4 /24). */
  networkKey: string;
  /** Slot among the demos of the same prefix / network (fair share, RS-M7); released with `slot`. */
  prefixSlot: number | null;
  networkSlot: number | null;
  createdAt: Date;
  expiresAt: Date;
  liveAiCalls: number;
  recordedAiCalls: number;
  writes: number;
  kbWrites: number;
  aiExhaustedAt: Date | null;
  /**
   * Operations already audited as refused for this demo (D-2: one `demo.action_blocked` row per
   * session and operation, however often it is retried). Bounded by the contract list; deleted
   * with the session.
   */
  blockedOps: string[];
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
      networkKey: { type: String, default: '' },
      prefixSlot: { type: Number, default: null },
      networkSlot: { type: Number, default: null },
      createdAt: { type: Date, required: true },
      expiresAt: { type: Date, required: true },
      liveAiCalls: { type: Number, default: 0 },
      recordedAiCalls: { type: Number, default: 0 },
      writes: { type: Number, default: 0 },
      kbWrites: { type: Number, default: 0 },
      aiExhaustedAt: { type: Date, default: null },
      blockedOps: { type: [String], default: [] },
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
// Fair share (RS-M7): the same atomic slot claim per client prefix and per network.
sessionSchema.index(
  { clientKey: 1, prefixSlot: 1 },
  { unique: true, partialFilterExpression: { prefixSlot: { $type: 'number' } } },
);
sessionSchema.index(
  { networkKey: 1, networkSlot: 1 },
  { unique: true, partialFilterExpression: { networkSlot: { $type: 'number' } } },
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
   * Inserts the session holding three slots at once: a global one (0..maxConcurrent-1), one
   * among its client prefix's demos and one among its network's. Each is a unique partial index,
   * so parallel creations can never exceed any of the caps (no read-then-write race): a
   * concurrent winner makes the insert fail and other free slots are tried. Once half the global
   * slots are taken, a prefix and a network may only use half their allowance (fair share).
   * Returns `global`, `prefix` or `network` for the cap that refused, or null when claimed.
   */
  async claimSlot(
    doc: Omit<DemoSessionDoc, 'slot' | 'prefixSlot' | 'networkSlot'>,
    caps: { global: number; prefix: number; network: number },
    random: () => number = Math.random,
  ): Promise<'global' | 'prefix' | 'network' | null> {
    const shuffled = (values: number[]) =>
      values
        .map((v) => ({ v, key: random() }))
        .sort((a, b) => a.key - b.key)
        .map((e) => e.v);
    const free = (used: readonly (number | null)[], cap: number) =>
      shuffled([...Array(cap).keys()].filter((n) => !used.includes(n)));
    let refused: 'global' | 'prefix' | 'network' = 'global';
    for (let round = 0; round < 6; round++) {
      const held = await this.sessions
        .find(
          { slot: op({ $type: 'number' }) },
          { slot: 1, clientKey: 1, networkKey: 1, prefixSlot: 1, networkSlot: 1 },
        )
        .lean<
          Pick<DemoSessionDoc, 'slot' | 'clientKey' | 'networkKey' | 'prefixSlot' | 'networkSlot'>[]
        >()
        .exec();
      const busy = held.length * 2 >= caps.global;
      const prefixCap = busy ? Math.max(1, Math.floor(caps.prefix / 2)) : caps.prefix;
      const networkCap = busy ? Math.max(1, Math.floor(caps.network / 2)) : caps.network;
      const mine = held.filter((h) => h.clientKey === doc.clientKey);
      const neighbours = held.filter((h) => h.networkKey === doc.networkKey);
      const globals = free(
        held.map((h) => h.slot),
        caps.global,
      );
      // Indices span the full allowance (that hard cap is atomic on the unique index); the
      // halved share applies to how many a prefix or network already holds.
      const prefixes = free(
        mine.map((h) => h.prefixSlot),
        caps.prefix,
      );
      const networks = free(
        neighbours.map((h) => h.networkSlot),
        caps.network,
      );
      if (globals.length === 0) return 'global';
      if (prefixes.length === 0 || mine.length >= prefixCap) return 'prefix';
      if (networks.length === 0 || neighbours.length >= networkCap) return 'network';
      try {
        await this.sessions.create([
          { ...doc, slot: globals[0], prefixSlot: prefixes[0], networkSlot: networks[0] },
        ]);
        return null;
      } catch (err) {
        if (!isDuplicate(err)) throw err;
        // A slot was taken meanwhile (or the session id exists: a retry of the same session).
        if (await this.sessions.exists({ _id: doc._id })) return null;
        refused = 'global';
      }
    }
    return refused;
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
   * Records that `operation` was refused for this demo; true only the first time (atomic: the
   * filter excludes sessions that already list it, so concurrent refusals see one winner).
   */
  async firstRefusal(id: string, operation: string): Promise<boolean> {
    const res = await this.sessions
      .updateOne(
        { _id: id, blockedOps: op({ $ne: operation }) },
        { $push: { blockedOps: operation } },
      )
      .exec();
    return res.modifiedCount === 1;
  }

  /**
   * Claims a purge (expiry job and sweeper may race): the session moves to `deleting` with a
   * lease. Returns the session, or null when another purge holds the lease or, with
   * `finalPassDueBefore`, when the first pass is done (`purgedAt` set) but the final pass is not
   * due yet (purged after that instant). The check is part of the atomic update: a purge acting
   * on a stale read (the sweeper's snapshot, the expiry job's `find`) cannot claim a fresh
   * tombstone and remove it before the window for writes racing the first pass has passed.
   * `null` claims regardless (a forced final pass).
   */
  async claimPurge(
    id: string,
    now: Date,
    leaseMs: number,
    finalPassDueBefore: Date | null,
  ): Promise<DemoSessionDoc | null> {
    const lease = { $or: [{ purgeLockedUntil: null }, { purgeLockedUntil: op({ $lt: now }) }] };
    const conditions: object[] = [lease];
    if (finalPassDueBefore) {
      conditions.push({
        $or: [{ purgedAt: null }, { purgedAt: op({ $lte: finalPassDueBefore }) }],
      });
    }
    return this.sessions
      .findOneAndUpdate(
        { _id: id, $and: conditions },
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

  /**
   * First pass done: the slot is free again; a tombstone stays for the final pass. `lease` is the
   * `purgeLockedUntil` its claim set (the ownership token): a purger whose lease expired and was
   * claimed by another purge changes nothing. False when the lease was lost.
   */
  async markPurged(id: string, lease: Date, purgedAt: Date): Promise<boolean> {
    const res = await this.sessions
      .updateOne(
        { _id: id, purgeLockedUntil: lease },
        {
          $set: {
            status: 'purged',
            slot: null,
            prefixSlot: null,
            networkSlot: null,
            purgedAt,
            purgeLockedUntil: null,
            lastError: null,
          },
        },
      )
      .exec();
    return res.modifiedCount === 1;
  }

  /** Gives up a failed purge's lease, only while it is still this purger's (see markPurged). */
  async releaseLease(id: string, lease: Date, error: string): Promise<void> {
    await this.sessions
      .updateOne(
        { _id: id, purgeLockedUntil: lease },
        { $set: { purgeLockedUntil: null, lastError: error.slice(0, 300) } },
      )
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
   * widget and mail caps), its storage ledger (`storage_usage`; demo bytes are charged to no
   * account, so there is nothing to give back) and quarantined inbound mail routed to it. The
   * workspace id is a ULID, so it is safe inside a regex.
   */
  async deleteWorkspaceKeys(workspaceId: string): Promise<void> {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(workspaceId)) throw new Error('not a workspace id');
    await runAsSystem('demo purge: counters and quota keys of a demo workspace', async () => {
      await counterModel(this.connection)
        .deleteMany({ _id: op({ $regex: `^${workspaceId}:` }) })
        .exec();
      const quotas = this.connection.models['QuotaCounter'] as Model<{ _id: string }> | undefined;
      await quotas?.deleteMany({ _id: op({ $regex: workspaceId }) }).exec();
      await storageUsageModel(this.connection).deleteOne({ _id: workspaceId }).exec();
      // Held inbound mail routed to the workspace (a demo has no channel, but stay complete).
      await ticketingModels(this.connection)
        .quarantine.deleteMany({ routedWorkspaceId: workspaceId })
        .exec();
    });
  }

  /**
   * Deletes the accounts' entries in system collections keyed by the account: the daily KB
   * embedding slice counters and the storage aggregate of an owner (release fixes). Without it
   * an embedding job of the demo leaves a counter naming its owner for up to two days.
   */
  async deleteAccountKeys(userIds: readonly string[]): Promise<void> {
    if (userIds.length === 0) return;
    await kbPlatformSystemRepository.deleteOwnerCounters(this.connection, userIds);
    await runAsSystem('demo purge: storage aggregates of demo accounts', async () => {
      await storageOwnerUsageModel(this.connection)
        .deleteMany({ _id: op({ $in: [...userIds] }) })
        .exec();
    });
  }

  /**
   * Every workspace the accounts are members of, soft-deleted ones included (the purge is
   * membership-based: anything a demo account created or joined goes with it, RS-H1).
   */
  async workspacesOfUsers(userIds: readonly string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    return runAsSystem('demo purge: workspaces of demo accounts', async () => {
      const rows = await this.db
        .selectFrom('memberships')
        .select('memberships.workspace_id')
        .where('memberships.user_id', 'in', [...userIds])
        .execute();
      return [...new Set(rows.map((r) => r.workspace_id))];
    });
  }

  /**
   * Revokes what demo accounts created outside their own workspaces, should anything get there:
   * API keys they minted and invites they sent, in any workspace (defence in depth; demo
   * accounts are refused both operations, RS-H1).
   */
  async revokeCreatedBy(
    userIds: readonly string[],
    now: Date,
  ): Promise<{ workspaceId: string; keyId: string }[]> {
    if (userIds.length === 0) return [];
    return runAsSystem('demo purge: keys and invites created by demo accounts', async () => {
      const keys = await this.db
        .selectFrom('api_keys')
        .select(['api_keys.id', 'api_keys.workspace_id'])
        .where('api_keys.created_by', 'in', [...userIds])
        .where('api_keys.revoked_at', 'is', null)
        .execute();
      if (keys.length > 0) {
        await this.db
          .updateTable('api_keys')
          .set({ revoked_at: now })
          .where(
            'api_keys.id',
            'in',
            keys.map((k) => k.id),
          )
          .execute();
      }
      await this.db
        .updateTable('invites')
        .set({ revoked_at: now })
        .where('invites.invited_by', 'in', [...userIds])
        .where('invites.revoked_at', 'is', null)
        .execute();
      return keys.map((k) => ({ workspaceId: k.workspace_id, keyId: k.id }));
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
