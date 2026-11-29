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
 * Rejects UPDATE and DELETE statements that target an append-only table, at any nesting
 * level, unless they run in an explicit system scope (retention jobs). TiDB has no triggers,
 * so this is the database-independent enforcement point; the audit repository also exposes
 * no update or delete method.
 */
export class AppendOnlyPlugin implements KyselyPlugin {
  constructor(private readonly tables: ReadonlySet<string> = APPEND_ONLY_TABLES) {}

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    if (currentScope()?.kind !== 'system') this.check(args.node);
    return args.node;
  }

  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }

  private check(node: unknown): void {
    if (Array.isArray(node)) {
      for (const n of node) this.check(n);
      return;
    }
    if (!isNode(node)) return;
    let targets: string[] = [];
    if (node.kind === 'UpdateQueryNode') targets = tableNames(node['table']);
    if (node.kind === 'DeleteQueryNode') targets = tableNames(node['from']);
    for (const t of targets) {
      if (this.tables.has(t)) {
        throw new TenantScopeError(`table "${t}" is append-only; UPDATE/DELETE are not allowed`);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value) || isNode(value)) this.check(value);
    }
  }
}
