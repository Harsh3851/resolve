import { AsyncLocalStorage } from 'node:async_hooks';

declare const workspaceIdBrand: unique symbol;
/** A workspace id that came from a verified membership (resolveTenant) or a stored job record. */
export type WorkspaceId = string & { readonly [workspaceIdBrand]: true };

export interface TenantScope {
  readonly kind: 'tenant';
  readonly workspaceId: WorkspaceId;
  readonly userId?: string;
  readonly requestId?: string;
}

/** Explicit, audited cross-tenant access (migrations, readiness, purge and retention jobs). */
export interface SystemScope {
  readonly kind: 'system';
  readonly reason: string;
}

export type DataScope = TenantScope | SystemScope;

export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantScopeError';
  }
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const storage = new AsyncLocalStorage<DataScope>();

/** Brands a workspace id. Only resolveTenant and the job runner may call this. */
export function toWorkspaceId(value: string): WorkspaceId {
  if (!ULID.test(value)) throw new TenantScopeError('workspace id must be a ULID');
  return value as WorkspaceId;
}

export function currentScope(): DataScope | undefined {
  return storage.getStore();
}

/** Thenables (Mongoose queries, Kysely builders) resolve to a Promise of their value. */
export type Scoped<T> = T extends PromiseLike<infer U> ? Promise<U> : T;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Runs `fn` inside `scope`. Lazy thenables (a Mongoose Query only executes when awaited)
 * are started INSIDE the scope, otherwise they would run after the scope has exited.
 */
function runScoped<T>(scope: DataScope, fn: () => T): Scoped<T> {
  return storage.run(scope, () => {
    const result = fn();
    return (isThenable(result) ? Promise.resolve(result) : result) as Scoped<T>;
  });
}

/** Runs `fn` with every data access scoped to one workspace. Nested scopes may not switch tenant. */
export function runInTenant<T>(scope: Omit<TenantScope, 'kind'>, fn: () => T): Scoped<T> {
  const outer = storage.getStore();
  if (outer?.kind === 'tenant' && outer.workspaceId !== scope.workspaceId) {
    throw new TenantScopeError('cannot switch workspace inside a tenant scope');
  }
  return runScoped({ kind: 'tenant', ...scope }, fn);
}

/** Runs `fn` with unscoped access. The reason is mandatory and is logged by the guards' callers. */
export function runAsSystem<T>(reason: string, fn: () => T): Scoped<T> {
  if (reason.trim().length < 3) throw new TenantScopeError('system scope requires a reason');
  return runScoped({ kind: 'system', reason }, fn);
}
