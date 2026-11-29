import type {
  Aggregate,
  Document,
  Model,
  PipelineStage,
  QueryOptions,
  Query,
  Schema,
  UpdateQuery,
} from 'mongoose';
import { currentScope, TenantScopeError, type TenantScope } from '../tenancy/context.js';

export const TENANT_KEY = 'workspaceId';

const systemSchemas = new WeakSet<Schema>();

/** Declares a schema as a system collection (no workspaceId). Every other schema must be tenant-scoped. */
export function markSystemSchema<S extends Schema>(schema: S): S {
  systemSchemas.add(schema);
  return schema;
}

const GUARDED_QUERIES = [
  'countDocuments',
  'distinct',
  'find',
  'findOne',
  'findOneAndDelete',
  'findOneAndReplace',
  'findOneAndUpdate',
  'replaceOne',
  'updateMany',
  'updateOne',
  'deleteMany',
  'deleteOne',
] as const;
const REPLACE_QUERIES = new Set(['findOneAndReplace', 'replaceOne']);

type Doc = Record<string, unknown>;
const isObject = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Returns the tenant scope, or undefined for a system scope; throws when there is no scope. */
function requireScope(operation: string, model: string): TenantScope | undefined {
  const scope = currentScope();
  if (!scope) throw new TenantScopeError(`${model}.${operation} outside a tenant scope`);
  return scope.kind === 'tenant' ? scope : undefined;
}

function assertFilter(filter: unknown, scope: TenantScope, where: string): void {
  // Top-level strict string equality: operator objects ($in, $ne, $exists) never qualify, and
  // anything else in the filter is AND-ed with it, so it can only narrow the result.
  if (!isObject(filter) || filter[TENANT_KEY] !== scope.workspaceId) {
    throw new TenantScopeError(
      `${where}: filter must include ${TENANT_KEY} equal to the current workspace`,
    );
  }
}

function assertDocument(doc: unknown, scope: TenantScope, where: string): void {
  if (!isObject(doc) || doc[TENANT_KEY] !== scope.workspaceId) {
    throw new TenantScopeError(`${where}: document ${TENANT_KEY} must equal the current workspace`);
  }
}

/** Updates may not touch workspaceId (pipeline updates are rejected because they can compute it). */
function assertUpdate(update: unknown, where: string): void {
  if (update === undefined || update === null) return;
  if (Array.isArray(update))
    throw new TenantScopeError(`${where}: pipeline updates are not allowed`);
  if (!isObject(update)) return;
  for (const [key, value] of Object.entries(update)) {
    if (key === TENANT_KEY) throw new TenantScopeError(`${where}: ${TENANT_KEY} is immutable`);
    if (!key.startsWith('$') || !isObject(value)) continue;
    if (TENANT_KEY in value) throw new TenantScopeError(`${where}: ${TENANT_KEY} is immutable`);
    if (key === '$rename' && Object.values(value).includes(TENANT_KEY)) {
      throw new TenantScopeError(`${where}: ${TENANT_KEY} is immutable`);
    }
  }
}

/** Atlas Search equality filter: `{ equals: { path: 'workspaceId', value } }` in compound.filter. */
function searchIsScoped(spec: unknown, scope: TenantScope): boolean {
  const compound = isObject(spec) ? spec['compound'] : undefined;
  const filters = isObject(compound) ? compound['filter'] : undefined;
  return (
    Array.isArray(filters) &&
    filters.some((f: unknown) => {
      const eq = isObject(f) ? f['equals'] : undefined;
      return isObject(eq) && eq['path'] === TENANT_KEY && eq['value'] === scope.workspaceId;
    })
  );
}

/**
 * First stage must scope the pipeline: `$match` on workspaceId, or (Atlas, must be first)
 * `$vectorSearch` with `filter.workspaceId` / `$search` with a compound equality filter (N9).
 */
function firstMatchIsScoped(pipeline: unknown, scope: TenantScope): boolean {
  if (!Array.isArray(pipeline) || pipeline.length === 0) return false;
  const first: unknown = pipeline[0];
  if (!isObject(first)) return false;
  const match = first['$match'];
  if (isObject(match)) return match[TENANT_KEY] === scope.workspaceId;
  const vector = first['$vectorSearch'];
  if (isObject(vector)) {
    const filter = vector['filter'];
    return isObject(filter) && filter[TENANT_KEY] === scope.workspaceId;
  }
  if (first['$search'] !== undefined) return searchIsScoped(first['$search'], scope);
  return false;
}

/** Walks a pipeline (recursively) and rejects any stage that can read or write outside the tenant. */
function assertPipeline(pipeline: readonly unknown[], scope: TenantScope, where: string): void {
  for (const stage of pipeline) {
    if (!isObject(stage)) continue;
    for (const [op, spec] of Object.entries(stage)) {
      switch (op) {
        case '$out':
        case '$merge':
          throw new TenantScopeError(`${where}: ${op} is not allowed in tenant scope`);
        case '$lookup':
        case '$unionWith': {
          const sub = isObject(spec) ? spec['pipeline'] : undefined;
          if (!firstMatchIsScoped(sub, scope)) {
            throw new TenantScopeError(
              `${where}: ${op} needs a pipeline whose first stage is $match on ${TENANT_KEY}`,
            );
          }
          assertPipeline(sub as unknown[], scope, where);
          break;
        }
        case '$graphLookup': {
          const restrict = isObject(spec) ? spec['restrictSearchWithMatch'] : undefined;
          if (!isObject(restrict) || restrict[TENANT_KEY] !== scope.workspaceId) {
            throw new TenantScopeError(
              `${where}: $graphLookup needs restrictSearchWithMatch on ${TENANT_KEY}`,
            );
          }
          break;
        }
        case '$facet':
          if (isObject(spec)) {
            for (const sub of Object.values(spec)) {
              if (Array.isArray(sub)) assertPipeline(sub, scope, where);
            }
          }
          break;
        default:
          break;
      }
    }
  }
}

/**
 * Global Mongoose plugin enforcing tenancy by construction (ADR-0007). Every tenant model
 * operation must run inside a tenant scope and carry `workspaceId === scope.workspaceId`;
 * a system scope (runAsSystem) bypasses the check explicitly.
 */
export function tenancyPlugin(schema: Schema): void {
  const path = schema.path(TENANT_KEY) as { instance?: string } | undefined;
  if (!path) {
    if (systemSchemas.has(schema)) return;
    throw new TenantScopeError(
      `schema has no ${TENANT_KEY} path; add one or register it with markSystemSchema()`,
    );
  }
  if (path.instance !== 'String') throw new TenantScopeError(`${TENANT_KEY} must be a String path`);

  // Document-level writes (save of an existing doc, doc.updateOne(), doc.deleteOne()) filter by
  // `_id` plus the shard key captured at load time. With workspaceId as shard key, a hydrated
  // foreign `_id` matches nothing, and own-document operations pass the query guard (N3).
  const current: unknown = schema.get('shardKey');
  const shardKey = isObject(current) ? current : {};
  schema.set('shardKey', { ...shardKey, [TENANT_KEY]: 1 });

  // Mongoose's doc.updateOne() filters by `_id` only (it ignores the shard key), so it is
  // replaced by one that also filters by the workspaceId the document was loaded with.
  schema.method(
    'updateOne',
    function (this: Document, update: UpdateQuery<unknown>, options?: QueryOptions) {
      const internals = this as unknown as { $__?: { shardval?: Record<string, unknown> } };
      const loaded = internals.$__?.shardval;
      const workspaceId: unknown = loaded?.[TENANT_KEY] ?? this.get(TENANT_KEY);
      const model = this.constructor as Model<unknown>;
      return model
        .updateOne({ _id: this._id, [TENANT_KEY]: workspaceId }, update)
        .setOptions(options ?? {});
    },
    { suppressWarning: true },
  );

  schema.pre([...GUARDED_QUERIES], function (this: Query<unknown, unknown>) {
    const op = (this as unknown as { op?: string }).op ?? 'query';
    const where = `${this.model.modelName}.${op}`;
    const scope = requireScope(op, this.model.modelName);
    if (!scope) return;
    assertFilter(this.getFilter(), scope, where);
    if (REPLACE_QUERIES.has(op)) {
      assertDocument(this.getUpdate(), scope, where);
    } else {
      assertUpdate(this.getUpdate(), where);
    }
  });

  schema.pre('estimatedDocumentCount', function (this: Query<unknown, unknown>) {
    if (requireScope('estimatedDocumentCount', this.model.modelName)) {
      throw new TenantScopeError('estimatedDocumentCount counts every tenant; use countDocuments');
    }
  });

  schema.pre('save', function () {
    const model = (this.constructor as { modelName?: string }).modelName ?? 'document';
    const scope = requireScope('save', model);
    if (!scope) return;
    const value: unknown = this.get(TENANT_KEY);
    assertDocument({ [TENANT_KEY]: value }, scope, `${model}.save`);
  });

  schema.pre('insertMany', function (this: { modelName: string }, next, docs: unknown) {
    const scope = requireScope('insertMany', this.modelName);
    if (scope) {
      for (const doc of (Array.isArray(docs) ? docs : [docs]) as unknown[]) {
        const plain =
          isObject(doc) && typeof doc['toObject'] === 'function'
            ? (doc['toObject'] as () => unknown)()
            : doc;
        assertDocument(plain, scope, `${this.modelName}.insertMany`);
      }
    }
    next();
  });

  schema.pre('bulkWrite', function (this: { modelName: string }, next, ops: unknown) {
    const scope = requireScope('bulkWrite', this.modelName);
    if (scope) {
      const where = `${this.modelName}.bulkWrite`;
      for (const op of Array.isArray(ops) ? ops : []) {
        if (!isObject(op)) throw new TenantScopeError(`${where}: invalid operation`);
        const [kind, spec] = Object.entries(op)[0] ?? [];
        if (!isObject(spec)) throw new TenantScopeError(`${where}: invalid operation`);
        if (kind === 'insertOne') {
          assertDocument(spec['document'], scope, where);
        } else if (kind === 'replaceOne') {
          assertFilter(spec['filter'], scope, where);
          assertDocument(spec['replacement'], scope, where);
        } else if (kind === 'updateOne' || kind === 'updateMany') {
          assertFilter(spec['filter'], scope, where);
          assertUpdate(spec['update'], where);
        } else if (kind === 'deleteOne' || kind === 'deleteMany') {
          assertFilter(spec['filter'], scope, where);
        } else {
          throw new TenantScopeError(`${where}: unsupported operation ${String(kind)}`);
        }
      }
    }
    next();
  });

  schema.pre('aggregate', function (this: Aggregate<unknown>) {
    const model = this.model().modelName;
    const scope = requireScope('aggregate', model);
    if (!scope) return;
    const pipeline: PipelineStage[] = this.pipeline();
    if (!firstMatchIsScoped(pipeline, scope)) {
      throw new TenantScopeError(`${model}.aggregate: first stage must be $match on ${TENANT_KEY}`);
    }
    assertPipeline(pipeline, scope, `${model}.aggregate`);
  });

  // Change streams cannot be filtered by middleware; tenant models never expose them.
  schema.static('watch', function () {
    throw new TenantScopeError('watch() is not allowed on tenant models; use the events stream');
  });
}
