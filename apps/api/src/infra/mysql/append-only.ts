import type {
  KyselyPlugin,
  OperationNode,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';
import { currentScope, TenantScopeError } from '../tenancy/context.js';

/** Tables whose rows may only be inserted and read (the audit log). */
export const APPEND_ONLY_TABLES: ReadonlySet<string> = new Set(['audit_logs']);

/**
 * The only system-scope reason under which UPDATE/DELETE on an append-only table is allowed
 * (the Phase 9 retention purge). Every other scope, system included, is insert/read only.
 */
export const AUDIT_RETENTION_REASON = 'audit retention';

type Node = OperationNode & Record<string, unknown>;
const isNode = (v: unknown): v is Node =>
  typeof v === 'object' && v !== null && typeof (v as { kind?: unknown }).kind === 'string';

function tableNames(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const n of node) tableNames(n, out);
    return out;
  }
  if (!isNode(node)) return out;
  if (node.kind === 'TableNode') {
    const table = node['table'];
    const ident = isNode(table) ? table['identifier'] : undefined;
    const name = isNode(ident) ? ident['name'] : undefined;
    if (typeof name === 'string') out.push(name);
    return out;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value) || isNode(value)) tableNames(value, out);
  }
  return out;
}

/**
 * Append-only enforcement (Phase 2 review M6), at any nesting level:
 * - INSERT variants that can rewrite rows (`REPLACE`, `ON DUPLICATE KEY UPDATE`, `INSERT IGNORE`,
 *   `ON CONFLICT`, `OR ...`) are rejected in EVERY scope;
 * - UPDATE and DELETE are rejected unless the system scope's reason is exactly
 *   AUDIT_RETENTION_REASON.
 * TiDB has no triggers, so this is the database-independent application control; production
 * also runs the app as a DB user with only INSERT/SELECT on audit_logs (ARCHITECTURE 3.1).
 */
export class AppendOnlyPlugin implements KyselyPlugin {
  constructor(private readonly tables: ReadonlySet<string> = APPEND_ONLY_TABLES) {}

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const scope = currentScope();
    const retention = scope?.kind === 'system' && scope.reason === AUDIT_RETENTION_REASON;
    this.check(args.node, retention);
    return args.node;
  }

  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }

  private check(node: unknown, retention: boolean): void {
    if (Array.isArray(node)) {
      for (const n of node) this.check(n, retention);
      return;
    }
    if (!isNode(node)) return;
    if (node.kind === 'InsertQueryNode') {
      const rewrites =
        node['replace'] === true ||
        node['ignore'] === true ||
        node['onDuplicateKey'] !== undefined ||
        node['onConflict'] !== undefined ||
        node['orAction'] !== undefined;
      if (rewrites) {
        for (const t of tableNames(node['into'])) {
          if (this.tables.has(t)) {
            throw new TenantScopeError(
              `table "${t}" is append-only; REPLACE / upsert / IGNORE inserts are not allowed`,
            );
          }
        }
      }
    }
    let targets: string[] = [];
    if (node.kind === 'UpdateQueryNode') targets = tableNames(node['table']);
    if (node.kind === 'DeleteQueryNode') targets = tableNames(node['from']);
    if (!retention) {
      for (const t of targets) {
        if (this.tables.has(t)) {
          throw new TenantScopeError(`table "${t}" is append-only; UPDATE/DELETE are not allowed`);
        }
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value) || isNode(value)) this.check(value, retention);
    }
  }
}
