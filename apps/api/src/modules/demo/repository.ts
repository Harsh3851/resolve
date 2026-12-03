/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import type { Kysely, Transaction } from 'kysely';
import { Schema, type Connection, type Model } from 'mongoose';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { integrationsModels } from '../../infra/mongo/models/integrations.js';
import { ticketingModels } from '../../infra/mongo/models/ticketing.js';
import { counterModel } from '../../infra/mongo/outbox.js';
import { TENANT_KEY } from '../../infra/mongo/tenancy-plugin.js';
import type { Database, MysqlDb } from '../../infra/mysql/db.js';
import { TABLE_SCOPES } from '../../infra/mysql/tenant-guard.js';
import { AttachmentStore } from '../../infra/storage/attachment-store.js';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import { aiModels } from '../ai/repository.js';
import { kbModels } from '../kb/repository.js';
import { DEMO_PLAN } from './config.js';
import type { SeedDocs } from './seed.js';

/*
 * Tenant data of the demo module. Everything here runs inside the demo workspace's own tenant
 * scope, so the Mongoose and Kysely guards check every statement (ADR-0007).
 *
 * Seeding writes the fixture documents straight into the owning modules' collections in a few
 * bulk inserts instead of replaying ~100 service calls (each an outbox transaction with events,
 * audit and AI jobs): that keeps a demo under 3 s on Atlas M0 and never wakes the AI. Shapes are
 * validated by the modules' own Mongoose schemas (strict: unknown fields throw), and the
 * integration tests read the result back through the real routes.
 *
 * Purging is generic on purpose: it deletes the workspace from EVERY registered Mongo model
 * with a `workspaceId` path and every MySQL tenant table in the guard's registry, so a
 * collection or table added later is covered without touching this module.
 */

/** A mail a demo workspace would have sent (recorded instead; deleted with the workspace). */
export interface DemoMailDoc {
  workspaceId: string;
  to: string;
  subject: string;
  kind: 'ticket_reply' | 'csat_request' | 'other';
  ticketId: string | null;
  messageId: string | null;
  createdAt: Date;
}

const demoMailSchema = new Schema<DemoMailDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    to: { type: String, required: true },
    subject: { type: String, default: '' },
    kind: { type: String, enum: ['ticket_reply', 'csat_request', 'other'], required: true },
    ticketId: { type: String, default: null },
    messageId: { type: String, default: null },
    createdAt: { type: Date, required: true },
  },
  { collection: 'demo_mail', versionKey: false },
);
demoMailSchema.index({ workspaceId: 1, createdAt: -1 });

export function demoMailModel(connection: Connection): Model<DemoMailDoc> {
  return (
    (connection.models['DemoMail'] as Model<DemoMailDoc> | undefined) ??
    connection.model<DemoMailDoc>('DemoMail', demoMailSchema)
  );
}

const isDuplicate = (err: unknown): boolean => {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; writeErrors?: { code?: unknown; err?: { code?: unknown } }[] };
  if (e.writeErrors && e.writeErrors.length > 0) {
    return e.writeErrors.every((w) => (w.code ?? w.err?.code) === 11000);
  }
  return e.code === 11000;
};

/** Inserts documents whose ids are deterministic; ids that already exist are skipped. */
async function insertIdempotent<T>(model: Model<T>, docs: readonly T[]): Promise<void> {
  if (docs.length === 0) return;
  try {
    await model.insertMany(docs as T[], { ordered: false });
  } catch (err) {
    if (!isDuplicate(err)) throw err;
  }
}

/** MySQL tenant tables (registry order reversed: dependants before `workspaces`). */
const TENANT_TABLES = Object.entries(TABLE_SCOPES)
  .filter(([table, scope]) => scope !== 'global' && table !== 'workspaces')
  // The audit log is append-only by design (AppendOnlyPlugin + production grants): a demo's
  // trail is kept like any other and expires with the 400-day retention.
  .filter(([table]) => table !== 'audit_logs')
  .map(([table, scope]) => ({ table, column: (scope as { tenant: string }).tenant }));

export class DemoRepository {
  readonly mail: Model<DemoMailDoc>;

  constructor(
    private readonly connection: Connection,
    private readonly db: MysqlDb,
  ) {
    this.mail = demoMailModel(connection);
  }

  ensureIndexes(): Promise<void> {
    return ensureIndexes(this.connection, [this.mail as unknown as Model<never>]);
  }

  private scoped<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    return runInTenant({ workspaceId: toWorkspaceId(workspaceId) }, fn);
  }

  // ---------------------------------------------------------------- provisioning (MySQL)

  /** Adds a member inside the provisioning transaction (workspace's tenant scope). */
  addMember(
    trx: Transaction<Database>,
    workspaceId: string,
    userId: string,
    role: 'admin' | 'agent',
    now: Date,
  ): Promise<void> {
    return this.scoped(workspaceId, async () => {
      await trx
        .insertInto('memberships')
        .values({
          workspace_id: workspaceId,
          user_id: userId,
          role,
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
  }

  /** Marks the workspace as a demo in the system of record (orphan sweep, `plan` in the UI). */
  markDemo(trx: Transaction<Database>, workspaceId: string): Promise<void> {
    return this.scoped(workspaceId, async () => {
      await trx
        .updateTable('workspaces')
        .set({ plan: DEMO_PLAN })
        .where('workspaces.id', '=', workspaceId)
        .execute();
    });
  }

  /** The visitor lands in the demo workspace (`/auth/me` lastWorkspaceId). */
  async setLastWorkspace(trx: Kysely<Database>, userId: string, workspaceId: string) {
    await trx
      .updateTable('users')
      .set({ last_workspace_id: workspaceId })
      .where('users.id', '=', userId)
      .execute();
  }

  /** The session family dies with the demo: refresh tokens never outlive it. */
  async capRefreshFamily(trx: Kysely<Database>, familyId: string, expiresAt: Date) {
    await trx
      .updateTable('refresh_tokens')
      .set({ expires_at: expiresAt })
      .where('refresh_tokens.family_id', '=', familyId)
      .execute();
  }

  // ---------------------------------------------------------------- seeding (Mongo)

  /** Writes the seed documents (idempotent: re-running for the same session adds nothing). */
  seed(workspaceId: string, docs: SeedDocs): Promise<void> {
    const t = ticketingModels(this.connection);
    const ai = aiModels(this.connection);
    const kb = kbModels(this.connection);
    const an = integrationsModels(this.connection);
    return this.scoped(workspaceId, async () => {
      await Promise.all([
        insertIdempotent(t.tickets, docs.tickets),
        insertIdempotent(t.messages, docs.messages),
        insertIdempotent(t.customers, docs.customers),
        insertIdempotent(ai.triage, docs.triage),
        insertIdempotent(ai.drafts, docs.drafts),
        insertIdempotent(ai.actions, docs.actions),
        insertIdempotent(ai.chatTurns, docs.chatTurns),
        insertIdempotent(ai.verified, docs.verified),
        insertIdempotent(kb.collections, docs.kbCollections),
        insertIdempotent(kb.documents, docs.kbDocuments),
        insertIdempotent(kb.versions, docs.kbVersions),
        insertIdempotent(kb.chunks, docs.kbChunks),
        insertIdempotent(kb.state, docs.kbState),
        insertIdempotent(an.analyticsDays, docs.analyticsDays),
      ]);
      // Ticket numbers continue after the seeded ones (raised, never lowered: idempotent).
      await counterModel(this.connection)
        .updateOne(
          { _id: `${workspaceId}:tickets` },
          { $max: { seq: docs.ticketCount } },
          { upsert: true },
        )
        .exec();
    });
  }

  async recordMail(doc: DemoMailDoc): Promise<void> {
    await this.scoped(doc.workspaceId, async () => {
      await this.mail.create([doc]);
    });
  }

  listMail(workspaceId: string, limit = 20): Promise<DemoMailDoc[]> {
    return this.scoped(workspaceId, () =>
      this.mail
        .find({ workspaceId })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean<DemoMailDoc[]>()
        .exec(),
    );
  }

  /** The ticket of an outbound reply, by its RFC 5322 Message-ID. */
  ticketOfMail(workspaceId: string, messageId: string): Promise<string | null> {
    const t = ticketingModels(this.connection);
    return this.scoped(workspaceId, async () => {
      const m = await t.messages
        .findOne({ workspaceId, 'email.messageId': messageId }, { ticketId: 1 })
        .lean<{ ticketId: unknown }>()
        .exec();
      return m ? String(m.ticketId) : null;
    });
  }

  // ---------------------------------------------------------------- purge

  /**
   * Deletes the workspace from every tenant collection (registered models with workspaceId),
   * after its attachment files (raw GridFS, not a model) and their ledger, like the workspace
   * purge (infra/retention/purge.ts): files first, so an interrupted purge never leaves chunks
   * that nothing references (D-3).
   */
  async purgeMongo(workspaceId: string): Promise<void> {
    await new AttachmentStore(this.connection).deleteWorkspace(workspaceId);
    const models = this.connection
      .modelNames()
      .map((name) => this.connection.model(name))
      .filter((m) => TENANT_KEY in m.schema.paths);
    await this.scoped(workspaceId, async () => {
      for (const m of models) {
        await (m as Model<{ workspaceId: string }>).deleteMany({ workspaceId }).exec();
      }
    });
  }

  /**
   * Deletes the workspace's MySQL rows (every tenant table but the append-only audit log, then
   * the workspace) and the demo accounts with their sessions, in one transaction. Explicit
   * deletes instead of ON DELETE CASCADE: TiDB may run with foreign keys unenforced.
   */
  async purgeMysql(workspaceId: string | null, userIds: readonly string[]): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      if (workspaceId) {
        await this.scoped(workspaceId, async () => {
          for (const { table, column } of TENANT_TABLES) {
            await trx
              .deleteFrom(table as 'memberships')
              .where(`${table}.${column}` as 'memberships.workspace_id', '=', workspaceId)
              .execute();
          }
          await trx.deleteFrom('workspaces').where('workspaces.id', '=', workspaceId).execute();
        });
      }
      if (userIds.length > 0) {
        await trx
          .deleteFrom('refresh_tokens')
          .where('refresh_tokens.user_id', 'in', [...userIds])
          .execute();
        await trx
          .deleteFrom('email_tokens')
          .where('email_tokens.user_id', 'in', [...userIds])
          .execute();
        await trx
          .deleteFrom('users')
          .where('users.id', 'in', [...userIds])
          .execute();
      }
    });
  }
}
