import mongoose, { Schema, type Connection, type Model } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { ensureIndexes } from '../mongo/indexes.js';
import { markSystemSchema } from '../mongo/tenancy-plugin.js';
import { TtlCache } from '../ttl-cache.js';
import type { PlatformStorageGuard } from './platform-guard.js';

/*
 * Platform storage governance (release security RS-H2). Atlas M0 holds 512 MB for every tenant
 * together, and a full M0 refuses writes cluster-wide (tickets, inbound mail, sessions, jobs). Two
 * layers keep it below that:
 *
 * 1. Per-workspace byte quotas by tier: every insert into a charged collection reserves its BSON
 *    size against the workspace (atomic conditional `$inc`, like QuotaStore.reserve), through a
 *    global Mongoose plugin, so no write path can forget it. A daily reconciliation recounts the
 *    real bytes per workspace (deletes, TTL expiry and rolled-back inserts are corrected there).
 *    The same bytes are also reserved against the workspace's accountable owner account
 *    (`storage_owner_usage`, an aggregate cap across every workspace it owns, release security
 *    P1-3), so one verified account cannot hold `MAX_OWNED_WORKSPACES` full workspaces.
 * 2. A platform guard (platform-guard.ts) reads dbStats periodically. Near the limit it admits
 *    only verified workspaces and refuses new tenants; close to it, every charged write.
 *
 * Accounting is registered per Mongo connection (`registerStorageQuota`), so it is off in tests
 * and tools unless a test turns it on.
 */

export type StorageTier = 'demo' | 'unverified' | 'verified';

export interface StorageLimits {
  /** Total bytes one workspace may hold, per tier. */
  tiers: Record<StorageTier, number>;
  /**
   * Total bytes all the (non-demo) workspaces charged to one owner account may hold together.
   * Demo workspaces are throwaway and capped by their own tier only.
   */
  owner: number;
  /**
   * Attachment content (ADR-0022) comes from anonymous senders (widget visitors, inbound mail),
   * so it gets its own slice and can never crowd out messages and tickets:
   * - `share`: the most file bytes a workspace may hold, as a fraction of its tier;
   * - `coreReserve`: a fraction of the tier (and of the owner's aggregate) that files may never
   *   use, so text writes still succeed when files have taken all they may.
   */
  attachments: { share: number; coreReserve: number };
}

const MIB = 1024 * 1024;

export const DEFAULT_STORAGE_LIMITS: StorageLimits = {
  tiers: { demo: 2 * MIB, unverified: 2 * MIB, verified: 25 * MIB },
  owner: 50 * MIB,
  attachments: { share: 0.2, coreReserve: 0.1 },
};

/** How a write is charged: content (messages, tickets) or attachment bytes (stricter). */
export interface ReserveOptions {
  /**
   * Attachment bytes: refused unless the platform guard is in its normal state, and only up to
   * the tier (and owner aggregate) minus the core reserve.
   */
  attachment?: boolean;
}

/**
 * Collections whose inserts are charged to the document's `workspaceId`: everything tenant
 * content grows without a TTL of its own, plus AI call logs (90 days). Small settings documents,
 * counters and the outbox `events` (bounded and short-lived) are not charged.
 */
export const CHARGED_COLLECTIONS: ReadonlySet<string> = new Set([
  'tickets',
  'messages',
  'customers',
  'ai_drafts',
  'ai_triage',
  'ai_calls',
  'ai_chat_turns',
  'agent_actions',
  'webhook_deliveries',
  'widget_visitors',
  'demo_mail',
  'kb_documents',
  'kb_document_versions',
  'kb_chunks',
]);

/** The workspace has used its storage allowance (its tier limit). */
export class StorageQuotaError extends AppError {
  constructor(readonly limitBytes: number) {
    super(
      413,
      'QUOTA_EXCEEDED',
      'This workspace has used its storage allowance; delete content or verify the owner email',
      undefined,
      { reason: 'STORAGE_QUOTA_EXCEEDED' },
    );
    this.name = 'StorageQuotaError';
  }
}

/**
 * The account charged for this workspace has used its aggregate allowance across the workspaces
 * it owns (same status and code as the workspace limit; the reason tells them apart).
 */
export class OwnerStorageQuotaError extends AppError {
  constructor(readonly limitBytes: number) {
    super(
      413,
      'QUOTA_EXCEEDED',
      'The owner of this workspace has used the storage allowance shared by all their workspaces; delete content in one of them',
      undefined,
      { reason: 'STORAGE_OWNER_QUOTA_EXCEEDED' },
    );
    this.name = 'OwnerStorageQuotaError';
  }
}

/** The platform is close to its storage limit and refuses this write for now. */
export class PlatformStorageFullError extends AppError {
  readonly retryAfterSeconds = 300;
  constructor() {
    super(
      503,
      'SERVICE_UNAVAILABLE',
      'Storage is temporarily restricted; try again later',
      undefined,
      { reason: 'STORAGE_PLATFORM_FULL' },
    );
    this.name = 'PlatformStorageFullError';
  }
}

export interface StorageProfile {
  plan: string;
  verifiedOwner: boolean;
  /**
   * The account charged for the workspace's storage: a verified owner (lowest user id) or,
   * without one, the lowest-id owner; the same account outbound mail is charged to.
   */
  ownerUserId?: string | null;
}

/** Tier and accountable owner of a workspace (cached together). */
interface Charge {
  tier: StorageTier;
  /** Null for demo workspaces and workspaces without an owner. */
  owner: string | null;
}

interface UsageDoc {
  _id: string;
  bytes: number;
  updatedAt: Date;
  reconciledAt: Date | null;
  /**
   * Workspace ledger only: the account its bytes are charged to (set on every charged write and
   * by the recount). A soft-deleted workspace keeps its data until purge and stays charged to
   * this account until then (review M3); the purge gives the bytes back to it (review M2).
   */
  ownerUserId?: string | null;
}

const usageSchema = markSystemSchema(
  new Schema<UsageDoc>(
    {
      _id: String,
      bytes: Number,
      updatedAt: Date,
      reconciledAt: Date,
      ownerUserId: String,
    },
    { collection: 'storage_usage', versionKey: false },
  ),
);
// chargedWorkspaceCount (the usage endpoint and workspace creation) counts by owner.
usageSchema.index({ ownerUserId: 1 }, { sparse: true });

export function storageUsageModel(connection: Connection): Model<UsageDoc> {
  return (
    (connection.models['StorageUsage'] as Model<UsageDoc> | undefined) ??
    connection.model<UsageDoc>('StorageUsage', usageSchema)
  );
}

/** Aggregate ledger per owner account (`_id` = user id), same shape as the workspace ledger. */
const ownerUsageSchema = markSystemSchema(
  new Schema<UsageDoc>(
    { _id: String, bytes: Number, updatedAt: Date, reconciledAt: Date },
    { collection: 'storage_owner_usage', versionKey: false },
  ),
);

export function storageOwnerUsageModel(connection: Connection): Model<UsageDoc> {
  return (
    (connection.models['StorageOwnerUsage'] as Model<UsageDoc> | undefined) ??
    connection.model<UsageDoc>('StorageOwnerUsage', ownerUsageSchema)
  );
}

/** What a workspace's storage looks like right now (usage endpoint). */
export interface StorageUsageView {
  usedBytes: number;
  limitBytes: number;
  tier: StorageTier;
  reconciledAt: Date | null;
  /** The accountable owner's aggregate (null: demo or ownerless workspace). */
  owner: { userId: string; usedBytes: number; limitBytes: number } | null;
}

const isDuplicate = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
/** Server-built operator (the global sanitizeFilter would wrap it in $eq). */
const atMost = (n: number): unknown => mongoose.trusted({ $lte: n });

export interface StorageQuotaDeps {
  connection: Connection;
  /** Workspace plan and owner verification (cached here). */
  profile: (workspaceId: string) => Promise<StorageProfile | undefined>;
  limits?: Partial<Omit<StorageLimits, 'attachments'>> & {
    attachments?: Partial<StorageLimits['attachments']>;
  };
  platform?: PlatformStorageGuard;
  logger?: Logger;
  /**
   * Tier/owner cache TTL (default 60 s): verifying an email lifts the tier, and a change of the
   * accountable owner moves new charges, within a minute.
   */
  tierCacheMs?: number;
  demoPlan?: string;
}

export class StorageQuota {
  private readonly model: Model<UsageDoc>;
  private readonly ownerModel: Model<UsageDoc>;
  private readonly limits: StorageLimits;
  private readonly charges: TtlCache<Charge>;

  constructor(private readonly deps: StorageQuotaDeps) {
    this.model = storageUsageModel(deps.connection);
    this.ownerModel = storageOwnerUsageModel(deps.connection);
    this.limits = {
      tiers: { ...DEFAULT_STORAGE_LIMITS.tiers, ...deps.limits?.tiers },
      owner: deps.limits?.owner ?? DEFAULT_STORAGE_LIMITS.owner,
      attachments: { ...DEFAULT_STORAGE_LIMITS.attachments, ...deps.limits?.attachments },
    };
    this.charges = new TtlCache<Charge>(deps.tierCacheMs ?? 60_000, 10_000);
  }

  /** Aggregate allowance of one owner account (bytes). */
  get ownerLimit(): number {
    return this.limits.owner;
  }

  get platform(): PlatformStorageGuard | undefined {
    return this.deps.platform;
  }

  /** Tier and accountable owner of a workspace (cached). */
  private async charge(workspaceId: string): Promise<Charge> {
    const cached = this.charges.get(workspaceId);
    if (cached) return cached;
    const p = await this.deps.profile(workspaceId);
    if (!p) {
      // Soft-deleted (or gone): its data stays until purge, charged to the recorded account.
      const doc = await this.model.findById(workspaceId, { ownerUserId: 1 }).lean<UsageDoc>();
      const gone: Charge = { tier: 'unverified', owner: doc?.ownerUserId ?? null };
      this.charges.set(workspaceId, gone);
      return gone;
    }
    const tier: StorageTier =
      p.plan === (this.deps.demoPlan ?? 'demo')
        ? 'demo'
        : p.verifiedOwner
          ? 'verified'
          : 'unverified';
    const charge: Charge = { tier, owner: tier === 'demo' ? null : (p.ownerUserId ?? null) };
    this.charges.set(workspaceId, charge);
    return charge;
  }

  async tier(workspaceId: string): Promise<StorageTier> {
    return (await this.charge(workspaceId)).tier;
  }

  /** The account charged for the workspace (null: demo or no owner). */
  async ownerOf(workspaceId: string): Promise<string | null> {
    return (await this.charge(workspaceId)).owner;
  }

  /** Forget a cached tier and owner (owner verified, plan or ownership changed). */
  forgetTier(workspaceId: string): void {
    this.charges.delete(workspaceId);
  }

  async limitOf(workspaceId: string): Promise<number> {
    return this.limits.tiers[await this.tier(workspaceId)];
  }

  /**
   * Attachment allowance of a workspace (bytes): `budget` is the most its files may hold in all;
   * file writes are also charged to the tier only up to `ceiling` (the core reserve stays free).
   */
  async attachmentLimits(workspaceId: string): Promise<{ budget: number; ceiling: number }> {
    const tier = await this.limitOf(workspaceId);
    const { share, coreReserve } = this.limits.attachments;
    return {
      budget: Math.floor(tier * share),
      ceiling: Math.max(0, tier - Math.ceil(tier * coreReserve)),
    };
  }

  /**
   * Reserves `bytes` for `workspaceId` or throws StorageQuotaError (tier limit) or
   * PlatformStorageFullError (platform guard). `kind` labels the write in logs only.
   */
  async reserve(
    workspaceId: string,
    bytes: number,
    kind: string,
    opts: ReserveOptions = {},
  ): Promise<void> {
    if (!(bytes > 0)) return;
    const tier = await this.tier(workspaceId);
    const platform = this.deps.platform;
    // Files stop at the first sign of pressure (admission state), before any text write does.
    if (platform && (!platform.admits(tier) || (opts.attachment && platform.state !== 'ok'))) {
      this.deps.logger?.warn(
        { workspaceId, kind, bytes, platform: platform.state },
        'write refused by the platform storage guard',
      );
      throw new PlatformStorageFullError();
    }
    const reserveOf = (n: number) => Math.ceil(n * this.limits.attachments.coreReserve);
    const tierLimit = this.limits.tiers[tier];
    const limit = opts.attachment ? tierLimit - reserveOf(tierLimit) : tierLimit;
    const owner = await this.ownerOf(workspaceId);
    // The workspace ledger records the account charged (soft delete and purge use it).
    if (!(await this.take(this.model, workspaceId, bytes, limit, { ownerUserId: owner }))) {
      this.deps.logger?.warn({ workspaceId, kind, bytes, tier, limit }, 'storage quota reached');
      throw new StorageQuotaError(limit);
    }
    // Then the owner's aggregate. Both increments are atomic and conditional; a refusal here
    // gives the workspace's bytes back, so neither ledger can pass its limit under concurrency
    // (a racing writer may at worst be refused while the compensation is in flight).
    const ownerLimit = opts.attachment
      ? this.limits.owner - reserveOf(this.limits.owner)
      : this.limits.owner;
    if (owner && !(await this.take(this.ownerModel, owner, bytes, ownerLimit))) {
      await this.decrement(this.model, workspaceId, bytes);
      this.deps.logger?.warn(
        { workspaceId, ownerUserId: owner, kind, bytes, limit: this.limits.owner },
        'owner storage quota reached',
      );
      throw new OwnerStorageQuotaError(this.limits.owner);
    }
  }

  /** Like reserve, but answers false instead of throwing (best-effort payloads). */
  async tryReserve(workspaceId: string, bytes: number, kind: string): Promise<boolean> {
    try {
      await this.reserve(workspaceId, bytes, kind);
      return true;
    } catch (err) {
      if (
        err instanceof StorageQuotaError ||
        err instanceof OwnerStorageQuotaError ||
        err instanceof PlatformStorageFullError
      ) {
        return false;
      }
      throw err;
    }
  }

  /** Gives bytes back (content deleted), to the workspace and its owner. Never below zero. */
  async release(workspaceId: string, bytes: number, _kind: string): Promise<void> {
    if (!(bytes > 0)) return;
    await this.decrement(this.model, workspaceId, bytes);
    const owner = await this.ownerOf(workspaceId);
    if (owner) await this.decrement(this.ownerModel, owner, bytes);
  }

  private async decrement(model: Model<UsageDoc>, id: string, bytes: number): Promise<void> {
    await model.updateOne({ _id: id }, [
      {
        $set: {
          bytes: { $max: [0, { $subtract: [{ $ifNull: ['$bytes', 0] }, bytes] }] },
          updatedAt: '$$NOW',
        },
      },
    ]);
  }

  async usage(workspaceId: string): Promise<StorageUsageView> {
    const [doc, charge] = await Promise.all([
      this.model.findById(workspaceId).lean<UsageDoc>(),
      this.charge(workspaceId),
    ]);
    const ownerDoc = charge.owner
      ? await this.ownerModel.findById(charge.owner).lean<UsageDoc>()
      : null;
    return {
      usedBytes: doc?.bytes ?? 0,
      limitBytes: this.limits.tiers[charge.tier],
      tier: charge.tier,
      reconciledAt: doc?.reconciledAt ?? null,
      owner: charge.owner
        ? { userId: charge.owner, usedBytes: ownerDoc?.bytes ?? 0, limitBytes: this.limits.owner }
        : null,
    };
  }

  /** Sets the recounted total and the account charged for it (reconciliation). */
  async setUsage(
    workspaceId: string,
    bytes: number,
    at = new Date(),
    ownerUserId: string | null = null,
  ): Promise<void> {
    await this.model.updateOne(
      { _id: workspaceId },
      { $set: { bytes: Math.max(0, bytes), updatedAt: at, reconciledAt: at, ownerUserId } },
      { upsert: true },
    );
  }

  /** Creates the ledger collections and the owner index (production runs without autoIndex). */
  ensureIndexes(): Promise<void> {
    return ensureIndexes(this.deps.connection, [
      this.model as unknown as Model<never>,
      this.ownerModel as unknown as Model<never>,
    ]);
  }

  /** Workspaces whose bytes are charged to the account, soft-deleted ones until purge. */
  async chargedWorkspaceCount(ownerUserId: string): Promise<number> {
    return this.model.countDocuments({ ownerUserId });
  }

  /** Sets an owner's recounted aggregate (reconciliation). */
  async setOwnerUsage(ownerUserId: string, bytes: number, at = new Date()): Promise<void> {
    await this.ownerModel.updateOne(
      { _id: ownerUserId },
      { $set: { bytes: Math.max(0, bytes), updatedAt: at, reconciledAt: at } },
      { upsert: true },
    );
  }

  /**
   * Drops the ledger of a purged workspace and gives its bytes back to the account they were
   * charged to (recorded on the ledger; the current owner lookup only for older entries).
   * Called by the retention purge (review M2).
   */
  async forget(workspaceId: string): Promise<void> {
    const doc = await this.model.findOneAndDelete({ _id: workspaceId }).lean<UsageDoc>();
    const owner = doc?.ownerUserId ?? (await this.ownerOf(workspaceId).catch(() => null));
    this.charges.delete(workspaceId);
    if (owner && doc && doc.bytes > 0) await this.decrement(this.ownerModel, owner, doc.bytes);
  }

  /**
   * Removes an account's aggregate (account deletion, demo purge, or reconciliation once it owns
   * nothing): a missing document counts as zero, so nothing naming the account is kept.
   */
  async dropOwner(ownerUserId: string): Promise<void> {
    await this.ownerModel.deleteOne({ _id: ownerUserId });
  }

  /** Every workspace with a ledger entry (reconciliation). */
  async ledgerIds(): Promise<string[]> {
    const rows = await this.model.find({}, { _id: 1 }).lean<{ _id: string }[]>();
    return rows.map((r) => r._id);
  }

  /** Every owner account with an aggregate entry (reconciliation). */
  async ownerLedgerIds(): Promise<string[]> {
    const rows = await this.ownerModel.find({}, { _id: 1 }).lean<{ _id: string }[]>();
    return rows.map((r) => r._id);
  }

  /**
   * Atomic conditional increment: `bytes <= limit - n` is part of the filter, so concurrent
   * writers can never pass the limit together. A full document makes the filter miss and the
   * upsert collide on _id (E11000, "full"); two first writers racing on a new document collide
   * the same way, and the loser retries once as a plain conditional update.
   */
  private async take(
    model: Model<UsageDoc>,
    id: string,
    bytes: number,
    limit: number,
    set: Partial<UsageDoc> = {},
  ): Promise<boolean> {
    if (bytes > limit) return false;
    const now = new Date();
    try {
      await model.findOneAndUpdate(
        { _id: id, bytes: atMost(limit - bytes) },
        { $inc: { bytes }, $set: { ...set, updatedAt: now }, $setOnInsert: { reconciledAt: null } },
        { upsert: true },
      );
      return true;
    } catch (err) {
      if (!isDuplicate(err)) throw err;
      const r = await model.updateOne(
        { _id: id, bytes: atMost(limit - bytes) },
        { $inc: { bytes }, $set: { ...set, updatedAt: now } },
      );
      return r.modifiedCount === 1;
    }
  }
}

// ------------------------------------------------------------------ per-connection registry

const registry = new WeakMap<Connection, StorageQuota>();

/** Turns accounting on for every charged model on `connection` (composition root). */
export function registerStorageQuota(connection: Connection, quota: StorageQuota | null): void {
  if (quota) registry.set(connection, quota);
  else registry.delete(connection);
}

/** The connection's storage quota, or null when accounting is off (tests, tools). */
export function storageQuotaFor(connection: Connection): StorageQuota | null {
  return registry.get(connection) ?? null;
}

// ------------------------------------------------------------------ Mongoose plugin

const bsonSize = (doc: unknown): number => {
  try {
    return mongoose.mongo.BSON.calculateObjectSize(doc as Record<string, unknown>);
  } catch {
    return 0;
  }
};

const plainOf = (doc: unknown): Record<string, unknown> | null => {
  if (typeof doc !== 'object' || doc === null) return null;
  const d = doc as { toObject?: (o?: object) => unknown };
  const plain = typeof d.toObject === 'function' ? d.toObject({ depopulate: true }) : doc;
  return typeof plain === 'object' && plain !== null ? (plain as Record<string, unknown>) : null;
};

/**
 * Global plugin: inserts (save of a new document, create, insertMany) into a charged collection
 * reserve their BSON size against the document's workspace before they are written. Updates that
 * grow a document in place call `StorageQuota.reserve` explicitly (KB article edits).
 */
export function storageAccountingPlugin(schema: Schema): void {
  const collection: unknown = schema.get('collection');
  if (typeof collection !== 'string' || !CHARGED_COLLECTIONS.has(collection)) return;

  schema.pre('save', async function () {
    if (!this.isNew) return;
    const model = this.constructor as Model<unknown>;
    const quota = storageQuotaFor(model.db);
    if (!quota) return;
    const plain = plainOf(this);
    const ws = plain?.['workspaceId'];
    if (typeof ws !== 'string' || !plain) return;
    await quota.reserve(ws, bsonSize(plain), collection);
  });

  schema.pre('insertMany', async function (this: Model<unknown>, _next: unknown, docs: unknown) {
    const quota = storageQuotaFor(this.db);
    if (!quota) return;
    const perWorkspace = new Map<string, number>();
    for (const doc of (Array.isArray(docs) ? docs : [docs]) as unknown[]) {
      const plain = plainOf(doc);
      const ws = plain?.['workspaceId'];
      if (typeof ws !== 'string' || !plain) continue;
      perWorkspace.set(ws, (perWorkspace.get(ws) ?? 0) + bsonSize(plain));
    }
    for (const [ws, bytes] of perWorkspace) await quota.reserve(ws, bytes, collection);
  });
}
