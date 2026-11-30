import {
  hasPermission,
  type CreateSavedViewRequest,
  type SavedView,
  type UpdateSavedViewRequest,
} from '@resolve/shared';
import mongoose, { type Connection } from 'mongoose';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { ticketingModels, type SavedViewDoc } from '../../infra/mongo/models/ticketing.js';
import { op } from '../../infra/mongo/trusted.js';
import type { TenantContext } from '../context.js';

/** Personal views per member, and shared views per workspace. */
export const SAVED_VIEW_LIMIT = 50;

const toView = (d: SavedViewDoc): SavedView => ({
  id: String(d._id),
  name: d.name,
  scope: d.scope,
  ownerId: d.ownerId,
  filters: d.filters,
  position: d.position,
  createdAt: d.createdAt.toISOString(),
  updatedAt: d.updatedAt.toISOString(),
});

/**
 * Saved inbox views (web team request). Personal views belong to one member; shared views are
 * visible to every member and managed by admins (`workspace.update`). Filters are stored as the
 * list query's string values and validated against it by the contract.
 */
export class SavedViewsService {
  constructor(private readonly deps: { connection: Connection; clock: Clock }) {}

  private model() {
    return ticketingModels(this.deps.connection).savedViews;
  }

  /** Views the caller can see: their own personal views and all shared ones. */
  async visible(ctx: TenantContext): Promise<SavedView[]> {
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const docs = await this.model()
      .find({
        workspaceId: ctx.workspaceId,
        $or: [{ scope: 'shared' }, ...(userId ? [{ scope: 'personal', ownerId: userId }] : [])],
      })
      .sort({ scope: 1, position: 1, createdAt: 1 })
      .limit(2 * SAVED_VIEW_LIMIT)
      .lean<SavedViewDoc[]>()
      .exec();
    return docs.map(toView);
  }

  async create(ctx: TenantContext, input: CreateSavedViewRequest): Promise<SavedView> {
    const userId = this.requireUser(ctx);
    if (input.scope === 'shared') this.requireManager(ctx);
    const scopeFilter =
      input.scope === 'shared'
        ? { workspaceId: ctx.workspaceId, scope: 'shared' }
        : { workspaceId: ctx.workspaceId, scope: 'personal', ownerId: userId };
    const count = await this.model().countDocuments(scopeFilter).exec();
    if (count >= SAVED_VIEW_LIMIT) {
      throw new AppError(409, 'CONFLICT', `At most ${String(SAVED_VIEW_LIMIT)} views`);
    }
    const now = this.deps.clock.now();
    const [doc] = await this.model().create([
      {
        workspaceId: ctx.workspaceId,
        name: input.name,
        scope: input.scope,
        ownerId: userId,
        filters: input.filters,
        position: count,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    if (!doc) throw new Error('saved view insert returned nothing');
    return toView(doc.toObject());
  }

  async update(ctx: TenantContext, id: string, input: UpdateSavedViewRequest): Promise<SavedView> {
    const doc = await this.findEditable(ctx, id);
    const updated = await this.model()
      .findOneAndUpdate(
        { workspaceId: ctx.workspaceId, _id: doc._id },
        {
          $set: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.filters !== undefined ? { filters: input.filters } : {}),
            ...(input.position !== undefined ? { position: input.position } : {}),
            updatedAt: this.deps.clock.now(),
          },
        },
        { new: true },
      )
      .lean<SavedViewDoc>()
      .exec();
    if (!updated) throw AppError.notFound();
    return toView(updated);
  }

  async delete(ctx: TenantContext, id: string): Promise<void> {
    const doc = await this.findEditable(ctx, id);
    await this.model().deleteOne({ workspaceId: ctx.workspaceId, _id: doc._id }).exec();
  }

  /** A view the caller may change: their own personal view, or a shared one for managers. */
  private async findEditable(ctx: TenantContext, id: string): Promise<SavedViewDoc> {
    const userId = this.requireUser(ctx);
    const doc = await this.model()
      .findOne({ workspaceId: ctx.workspaceId, _id: op({ $eq: new mongoose.Types.ObjectId(id) }) })
      .lean<SavedViewDoc>()
      .exec();
    // Another member's personal view does not exist for the caller (no existence oracle).
    if (!doc || (doc.scope === 'personal' && doc.ownerId !== userId)) throw AppError.notFound();
    if (doc.scope === 'shared') this.requireManager(ctx);
    return doc;
  }

  private requireUser(ctx: TenantContext): string {
    if (ctx.principal.kind !== 'user') throw AppError.forbidden('Views belong to members');
    return ctx.principal.userId;
  }

  private requireManager(ctx: TenantContext): void {
    if (!ctx.role || !hasPermission(ctx.role, 'workspace.update')) {
      throw AppError.forbidden('Only admins can manage shared views');
    }
  }
}
