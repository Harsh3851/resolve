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

/** One audited entry into system scope. */
export interface SystemScopeAudit {
  reason: string;
  /** `file:line` of the runAsSystem call site. */
  caller: string;
  requestId?: string;
  /** Workspace of the enclosing tenant scope, if system scope was entered from one. */
  outerWorkspaceId?: string;
  /** A routine, high-frequency entry (job-queue polling): still audited, at a lower log level. */
  routine?: boolean;
}

export type SystemScopeAuditor = (entry: SystemScopeAudit) => void;

let auditor: SystemScopeAuditor = (entry) => {
  // Fallback until the process registers its logger: never drop the audit trail.
  process.emitWarning(`system scope entered: ${entry.reason} (${entry.caller})`, {
    code: 'RESOLVE_SYSTEM_SCOPE',
  });
};

/** Registers the audit sink (main.ts / scripts pass their pino logger). Returns the previous one. */
export function setSystemScopeAuditor(next: SystemScopeAuditor): SystemScopeAuditor {
  const previous = auditor;
  auditor = next;
  return previous;
}

/**
 * `file:line` of a frame above the caller of this function: `framesUp = 1` is the caller of
 * the function that calls callSite() (e.g. the caller of runAsSystem).
 */
export function callSite(framesUp = 1): string {
  // Stack: "Error", callSite, <function calling callSite>, then the frames above it.
  const line = new Error().stack?.split('\n')[2 + framesUp] ?? '';
  const match = /\(?((?:file:\/\/)?[^()\s]+:\d+):\d+\)?\s*$/.exec(line);
  return match?.[1]?.replace(/^file:\/\//, '') ?? 'unknown';
}

/**
 * Runs `fn` with unscoped access. Restricted by lint to `src/infra/**` and `system-repository.ts`
 * files (ADR-0007); every call is audited with its reason and call site.
 */
export function runAsSystem<T>(
  reason: string,
  fn: () => T,
  options: {
    requestId?: string;
    /** Real call site when entered through an audited infra helper (system-lookup.ts). */
    caller?: string;
    /** Marks routine polling (job claims, lease heartbeats); the auditor may log it at debug. */
    routine?: boolean;
  } = {},
): Scoped<T> {
  if (reason.trim().length < 3) throw new TenantScopeError('system scope requires a reason');
  const outer = storage.getStore();
  const requestId = options.requestId ?? (outer?.kind === 'tenant' ? outer.requestId : undefined);
  auditor({
    reason,
    caller: options.caller ?? callSite(),
    ...(requestId ? { requestId } : {}),
    ...(outer?.kind === 'tenant' ? { outerWorkspaceId: outer.workspaceId } : {}),
    ...(options.routine ? { routine: true } : {}),
  });
  return runScoped({ kind: 'system', reason }, fn);
}
