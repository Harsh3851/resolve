/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import mongoose, { Schema, type Connection, type Model } from 'mongoose';
import { markSystemSchema } from '../mongo/tenancy-plugin.js';
import { op } from '../mongo/trusted.js';
import type { MailPauseCheck } from './guarded-mailer.js';

/*
 * Operator kill switch for outbound mail (Phase 3 final check FC-M1, ADR-0018). A pause stops
 * customer replies, notices and surveys globally, for one workspace or for one account; with
 * `includeAccountMail` it also stops verification and reset mail. Paused replies are deferred
 * (re-checked every 15 minutes), never dropped. System collection: pauses are platform state.
 */

export type MailPauseScope = 'global' | 'workspace' | 'account';

export interface MailPauseDoc {
  _id: mongoose.Types.ObjectId;
  scope: MailPauseScope;
  targetId: string | null;
  includeAccountMail: boolean;
  reason: string;
  until: Date | null;
  createdAt: Date;
}

const schema = markSystemSchema(
  new Schema<MailPauseDoc>(
    {
      scope: { type: String, enum: ['global', 'workspace', 'account'], required: true },
      targetId: { type: String, default: null },
      includeAccountMail: { type: Boolean, default: false },
      reason: { type: String, required: true },
      until: { type: Date, default: null },
      createdAt: { type: Date, required: true },
    },
    { collection: 'mail_pauses', versionKey: false },
  ),
);
schema.index({ scope: 1, targetId: 1 });

export function mailPauseModel(connection: Connection): Model<MailPauseDoc> {
  return (
    (connection.models['MailPause'] as Model<MailPauseDoc> | undefined) ??
    connection.model<MailPauseDoc>('MailPause', schema)
  );
}

/** How long a pause list is cached per instance (a new pause applies everywhere within this). */
export const PAUSE_CACHE_MS = 15_000;

export class MailPauses implements MailPauseCheck {
  private cache: { at: number; pauses: MailPauseDoc[] } | null = null;

  constructor(
    private readonly connection: Connection,
    private readonly now: () => number = Date.now,
  ) {}

  private model() {
    return mailPauseModel(this.connection);
  }

  /** Active pauses (expired ones are ignored, and deleted lazily). */
  async list(): Promise<MailPauseDoc[]> {
    const now = new Date(this.now());
    return this.model()
      .find({ $or: [{ until: null }, { until: op({ $gt: now }) }] })
      .sort({ createdAt: -1 })
      .limit(500)
      .lean<MailPauseDoc[]>()
      .exec();
  }

  async add(p: Omit<MailPauseDoc, '_id' | 'createdAt'>): Promise<MailPauseDoc> {
    const [doc] = await this.model().create([{ ...p, createdAt: new Date(this.now()) }]);
    if (!doc) throw new Error('pause insert returned nothing');
    this.cache = null;
    return doc.toObject();
  }

  async remove(id: string): Promise<MailPauseDoc | null> {
    if (!mongoose.isValidObjectId(id)) return null;
    const doc = await this.model()
      .findOneAndDelete({ _id: op({ $eq: new mongoose.Types.ObjectId(id) }) })
      .lean<MailPauseDoc>()
      .exec();
    this.cache = null;
    return doc;
  }

  async isPaused(q: {
    workspaceId: string | undefined;
    accountId: string | undefined;
    accountMail: boolean;
  }): Promise<boolean> {
    const now = this.now();
    if (!this.cache || now - this.cache.at > PAUSE_CACHE_MS) {
      this.cache = { at: now, pauses: await this.list() };
    }
    return this.cache.pauses.some(
      (p) =>
        (p.until === null || p.until.getTime() > now) &&
        (!q.accountMail || p.includeAccountMail) &&
        (p.scope === 'global' ||
          (p.scope === 'workspace' && p.targetId === q.workspaceId) ||
          (p.scope === 'account' && p.targetId === q.accountId)),
    );
  }
}
