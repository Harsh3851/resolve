/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as classes; schema definitions are plain option objects by design */
import { Schema, type Connection, type Model } from 'mongoose';
import type { WidgetAiAnswers, WidgetIdentityMode } from '@resolve/shared';

/*
 * Chat widget collections (Phase 7). Both are tenant collections: every document carries
 * `workspaceId`, every declared index starts with it (the TTL index aside), and the Mongoose
 * tenancy plugin checks every operation against the request's tenant scope.
 *
 * - `widget_configs`: one per workspace. The publishable key embeds the workspace id, so the
 *   public API finds the workspace without any cross-tenant lookup and then compares the key
 *   in constant time. The identity-verification secret is AES-GCM ciphertext (SecretBox).
 * - `widget_visitors`: one per visitor session. `tokenVersion` rotates on every token refresh
 *   (a presented token must carry the current version), `keyVersion` ties the session to the
 *   publishable key it started with (rotating the key ends every session), `ticketId` is the ONE
 *   conversation the session may read.
 */

/** AI answers (ADR-0019) with the enablement record (who, when, which confirmation text). */
export interface WidgetAiAnswersDoc extends WidgetAiAnswers {
  enabledBy: string | null;
  enabledAt: Date | null;
  confirmationVersion: string | null;
}

export interface WidgetConfigDoc {
  workspaceId: string;
  enabled: boolean;
  publicKey: string | null;
  keyVersion: number;
  allowedOrigins: string[];
  title: string;
  greeting: string;
  accentColor: string;
  position: 'right' | 'left';
  locale: string;
  kbSuggestions: boolean;
  identityMode: WidgetIdentityMode;
  identitySecretEnc: string | null;
  identitySecretRotatedAt: Date | null;
  /** Absent on configs saved before AI answers existed (defaults apply: off). */
  aiAnswers?: WidgetAiAnswersDoc;
  createdAt: Date;
  updatedAt: Date;
}

export interface WidgetVisitorDoc {
  /** Visitor id (ULID). */
  _id: string;
  workspaceId: string;
  keyVersion: number;
  tokenVersion: number;
  /** The visitor's conversation (ticket id); null until the first message. */
  ticketId: string | null;
  /**
   * The conversation this visitor was detached from when it was deleted (restoring it re-links
   * the visitor); null otherwise.
   */
  detachedTicketId?: string | null;
  /** Verified email (identity verification) or null for anonymous visitors. */
  email: string | null;
  name: string | null;
  /** Origin the session started from; tokens only work from it. */
  origin: string;
  createdAt: Date;
  lastSeenAt: Date;
  /** Absolute end of the session (TTL index). */
  expiresAt: Date;
}

const configSchema = new Schema<WidgetConfigDoc>(
  {
    workspaceId: { type: String, required: true },
    enabled: { type: Boolean, required: true },
    publicKey: { type: String, default: null },
    keyVersion: { type: Number, required: true },
    allowedOrigins: { type: [String], default: [] },
    title: { type: String, required: true },
    greeting: { type: String, default: '' },
    accentColor: { type: String, required: true },
    position: { type: String, enum: ['right', 'left'], required: true },
    locale: { type: String, required: true },
    kbSuggestions: { type: Boolean, required: true },
    identityMode: { type: String, enum: ['off', 'optional', 'required'], required: true },
    identitySecretEnc: { type: String, default: null },
    identitySecretRotatedAt: { type: Date, default: null },
    // Validated by the shared zod schema on write; stored as one subdocument.
    aiAnswers: { type: Schema.Types.Mixed, default: undefined },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'widget_configs', versionKey: false, minimize: false },
);
configSchema.index({ workspaceId: 1 }, { unique: true });

const visitorSchema = new Schema<WidgetVisitorDoc>(
  {
    _id: { type: String, required: true },
    workspaceId: { type: String, required: true },
    keyVersion: { type: Number, required: true },
    tokenVersion: { type: Number, required: true },
    ticketId: { type: String, default: null },
    detachedTicketId: { type: String, default: null },
    email: { type: String, default: null },
    name: { type: String, default: null },
    origin: { type: String, required: true },
    createdAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'widget_visitors', versionKey: false, minimize: false },
);
visitorSchema.index({ workspaceId: 1, createdAt: -1 });
visitorSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

function model<T>(connection: Connection, name: string, schema: Schema<T>): Model<T> {
  return (connection.models[name] as Model<T> | undefined) ?? connection.model<T>(name, schema);
}

export function widgetModels(connection: Connection) {
  return {
    configs: model(connection, 'WidgetConfig', configSchema),
    visitors: model(connection, 'WidgetVisitor', visitorSchema),
  };
}

export type WidgetConfigPatch = Partial<Omit<WidgetConfigDoc, 'workspaceId' | 'createdAt'>>;

/** Tenant-bound access to one workspace's widget documents (ADR-0007). */
export function widgetRepository(connection: Connection, workspaceId: string) {
  const m = widgetModels(connection);
  const ws = { workspaceId };
  return {
    getConfig(): Promise<WidgetConfigDoc | null> {
      return m.configs.findOne(ws).lean<WidgetConfigDoc>().exec();
    },

    /** Upserts the config; `defaults` only apply when the document is created. */
    upsertConfig(
      set: WidgetConfigPatch,
      defaults: Omit<WidgetConfigDoc, 'workspaceId' | keyof WidgetConfigPatch | 'createdAt'> &
        Partial<WidgetConfigDoc>,
      now: Date,
    ): Promise<WidgetConfigDoc> {
      const onInsert: Record<string, unknown> = { createdAt: now };
      for (const [k, v] of Object.entries(defaults)) {
        if (!(k in set) && k !== 'workspaceId' && k !== 'createdAt') onInsert[k] = v;
      }
      return m.configs
        .findOneAndUpdate(
          ws,
          { $set: { ...set, updatedAt: now }, $setOnInsert: onInsert },
          { upsert: true, new: true },
        )
        .lean<WidgetConfigDoc>()
        .orFail()
        .exec();
    },

    async insertVisitor(doc: Omit<WidgetVisitorDoc, 'workspaceId'>): Promise<WidgetVisitorDoc> {
      const [created] = await m.visitors.create([{ ...doc, ...ws }]);
      if (!created) throw new Error('visitor insert returned nothing');
      return created.toObject();
    },

    findVisitor(id: string): Promise<WidgetVisitorDoc | null> {
      return m.visitors
        .findOne({ ...ws, _id: id })
        .lean<WidgetVisitorDoc>()
        .exec();
    },

    /** Rotates the token version iff it is still `expected` (a replayed old token loses). */
    rotateToken(id: string, expected: number, now: Date): Promise<WidgetVisitorDoc | null> {
      return m.visitors
        .findOneAndUpdate(
          { ...ws, _id: id, tokenVersion: expected },
          { $inc: { tokenVersion: 1 }, $set: { lastSeenAt: now } },
          { new: true },
        )
        .lean<WidgetVisitorDoc>()
        .exec();
    },

    /** Claims the visitor's (single) conversation id; false when one is already set. */
    async claimTicket(id: string, ticketId: string): Promise<boolean> {
      const r = await m.visitors
        .updateOne(
          { ...ws, _id: id, ticketId: null },
          { $set: { ticketId, detachedTicketId: null } },
        )
        .exec();
      return r.modifiedCount === 1;
    },

    /** Gives a claimed conversation id back (the ticket could not be created). */
    async releaseTicket(id: string, ticketId: string): Promise<void> {
      await m.visitors.updateOne({ ...ws, _id: id, ticketId }, { $set: { ticketId: null } }).exec();
    },

    /**
     * Detaches visitors from deleted conversations (per-ticket delete): they no longer see the
     * thread, and their next message opens a new conversation instead of reviving the old one.
     */
    async detachTickets(ticketIds: readonly string[]): Promise<number> {
      let detached = 0;
      for (const ticketId of ticketIds) {
        const r = await m.visitors
          .updateMany({ ...ws, ticketId }, { $set: { ticketId: null, detachedTicketId: ticketId } })
          .exec();
        detached += r.modifiedCount;
      }
      return detached;
    },

    /** Re-links visitors detached from `ticketId` that have not opened another conversation. */
    async reattachTicket(ticketId: string): Promise<number> {
      const r = await m.visitors
        .updateMany(
          { ...ws, ticketId: null, detachedTicketId: ticketId },
          { $set: { ticketId, detachedTicketId: null } },
        )
        .exec();
      return r.modifiedCount;
    },
  };
}

export type WidgetRepository = ReturnType<typeof widgetRepository>;
