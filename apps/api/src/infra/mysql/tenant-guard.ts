import type {
  KyselyPlugin,
  OperationNode,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';
import { currentScope, TenantScopeError, type TenantScope } from '../tenancy/context.js';

/** Every table is classified: tenant tables name their scope column, global tables are exempt. */
export type TableScope = { readonly tenant: string } | 'global';
export type TableRegistry = Readonly<Record<string, TableScope>>;

/** Classification of the relational data model (docs/ARCHITECTURE.md section 3.1). */
export const TABLE_SCOPES: TableRegistry = {
  workspaces: { tenant: 'id' },
  memberships: { tenant: 'workspace_id' },
  invites: { tenant: 'workspace_id' },
  api_keys: { tenant: 'workspace_id' },
  channels: { tenant: 'workspace_id' },
  sla_policies: { tenant: 'workspace_id' },
  webhook_endpoints: { tenant: 'workspace_id' },
  tool_configs: { tenant: 'workspace_id' },
  ai_settings: { tenant: 'workspace_id' },
  usage_counters: { tenant: 'workspace_id' },
  audit_logs: { tenant: 'workspace_id' },
  users: 'global',
  refresh_tokens: 'global',
  email_tokens: 'global',
  kysely_migration: 'global',
  kysely_migration_lock: 'global',
};

type Node = OperationNode & Record<string, unknown>;
const QUERY_KINDS = new Set([
  'SelectQueryNode',
  'UpdateQueryNode',
  'DeleteQueryNode',
  'InsertQueryNode',
]);

const isNode = (v: unknown): v is Node =>
  typeof v === 'object' && v !== null && typeof (v as { kind?: unknown }).kind === 'string';
const kindOf = (v: unknown): string | undefined => (isNode(v) ? v.kind : undefined);

function identifier(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.kind === 'IdentifierNode') return node['name'] as string;
  if (node.kind === 'SchemableIdentifierNode') return identifier(node['identifier']);
  if (node.kind === 'TableNode') return identifier(node['table']);
  if (node.kind === 'ColumnNode') return identifier(node['column']);
  return undefined;
}

/** Visits every operation node in the tree (depth first). */
function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (!isNode(node)) return;
  visit(node);
  // A column reference's `table` is a qualifier (often an alias), not a table access.
  if (node.kind === 'ReferenceNode') {
    walk(node['column'], visit);
    return;
  }
  // Kysely encodes an ORDER BY direction as RawNode('asc' | 'desc'). Only that exact,
  // parameter-free keyword is accepted in the direction slot (structural allowlist keyed on
  // the parent node); the ordered expression and collation are still walked (review M7).
  if (node.kind === 'OrderByItemNode') {
    const dir = node['direction'];
    if (dir !== undefined && !isSafeDirection(dir)) {
      throw new TenantScopeError('order direction must be asc or desc');
    }
    // `nulls` is emitted verbatim: only the builder's own 'first' | 'last' are accepted (RL1).
    const nulls = node['nulls'];
    if (nulls !== undefined && nulls !== 'first' && nulls !== 'last') {
      throw new TenantScopeError('order nulls must be first or last');
    }
    walk(node['orderBy'], visit);
    walk(node['collation'], visit);
    return;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value) || isNode(value)) walk(value, visit);
  }
}

const ORDER_DIRECTION = /^(asc|desc)$/i;

/** A parameterless RawNode holding exactly `asc` or `desc` (what orderBy(ref, dir) builds). */
function isSafeDirection(node: unknown): boolean {
  if (!isNode(node) || node.kind !== 'RawNode') return false;
  const fragments = node['sqlFragments'];
  const params = node['parameters'];
  return (
    Array.isArray(fragments) &&
    fragments.length === 1 &&
    ORDER_DIRECTION.test(String(fragments[0]).trim()) &&
    Array.isArray(params) &&
    params.length === 0
  );
}

interface TableRef {
  name: string;
  alias: string;
  scopeColumn: string;
  /** Predicates that may satisfy this table besides WHERE (its JOIN ... ON). */
  on?: unknown;
}

interface Conjunct {
  qualifier?: string;
  column: string;
}

/** Collects `ref = <workspace>` equalities from a top-level AND chain. OR/IN never qualify. */
function scopedConjuncts(
  predicate: unknown,
  workspaceId: string,
  out: Conjunct[] = [],
): Conjunct[] {
  if (!isNode(predicate)) return out;
  if (predicate.kind === 'WhereNode' || predicate.kind === 'OnNode') {
    return scopedConjuncts(
      predicate[predicate.kind === 'WhereNode' ? 'where' : 'on'],
      workspaceId,
      out,
    );
  }
  if (predicate.kind === 'ParensNode') return scopedConjuncts(predicate['node'], workspaceId, out);
  if (predicate.kind === 'AndNode') {
    scopedConjuncts(predicate['left'], workspaceId, out);
    scopedConjuncts(predicate['right'], workspaceId, out);
    return out;
  }
  if (predicate.kind !== 'BinaryOperationNode') return out;
  const op = predicate['operator'];
  if (!isNode(op) || op['operator'] !== '=') return out;
  const pairs = [
    [predicate['leftOperand'], predicate['rightOperand']],
    [predicate['rightOperand'], predicate['leftOperand']],
  ] as const;
  for (const [ref, value] of pairs) {
    if (kindOf(ref) !== 'ReferenceNode' || kindOf(value) !== 'ValueNode') continue;
    if ((value as Node)['value'] !== workspaceId) continue;
    const column = identifier((ref as Node)['column']);
    if (column) out.push({ column, qualifier: identifier((ref as Node)['table']) });
  }
  return out;
}

export class TenantGuardPlugin implements KyselyPlugin {
  constructor(private readonly registry: TableRegistry = TABLE_SCOPES) {}

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const scope = currentScope();
    if (scope?.kind === 'system') return args.node;
    this.check(args.node, scope);
    return args.node;
  }

  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }

  private check(root: RootOperationNode, scope: TenantScope | undefined): void {
    if (root.kind === 'RawNode') {
      throw new TenantScopeError('raw SQL requires runAsSystem(); use the query builder');
    }
    if (scope && !QUERY_KINDS.has(root.kind)) {
      throw new TenantScopeError(`${root.kind} is not allowed in tenant scope`);
    }
    const cteNames = new Set<string>();
    walk(root, (n) => {
      if (n.kind === 'CommonTableExpressionNameNode') {
        const name = identifier(n['table']);
        // A CTE named like a registered table would shadow it and disable the guard (N2).
        if (name && name in this.registry) {
          throw new TenantScopeError(`CTE name "${name}" shadows a registered table`);
        }
        if (name) cteNames.add(name);
      }
    });
    walk(root, (n) => {
      if (n.kind === 'RawNode') {
        throw new TenantScopeError('raw SQL requires runAsSystem(); use the query builder');
      }
      if (n.kind === 'TableNode') {
        const name = identifier(n);
        if (name && !cteNames.has(name) && !(name in this.registry)) {
          throw new TenantScopeError(`table "${name}" is not classified in the tenant registry`);
        }
        const cls = name ? this.registry[name] : undefined;
        if (!scope && cls !== undefined && cls !== 'global') {
          throw new TenantScopeError(
            `tenant table "${String(name)}" accessed outside a tenant scope`,
          );
        }
      }
      if (scope && QUERY_KINDS.has(n.kind)) this.checkQuery(n, scope, cteNames);
    });
  }

  private tableRef(
    node: unknown,
    cteNames: ReadonlySet<string>,
    on?: unknown,
  ): TableRef | undefined {
    let table = node;
    let alias: string | undefined;
    if (kindOf(node) === 'AliasNode') {
      table = (node as Node)['node'];
      alias = identifier((node as Node)['alias']);
    }
    if (kindOf(table) !== 'TableNode') return undefined; // derived tables are checked as their own query
    const name = identifier(table);
    if (!name || cteNames.has(name)) return undefined;
    const cls = this.registry[name];
    if (cls === undefined || cls === 'global') return undefined;
    return { name, alias: alias ?? name, scopeColumn: cls.tenant, on };
  }

  private checkQuery(q: Node, scope: TenantScope, cteNames: ReadonlySet<string>): void {
    const ws = scope.workspaceId;
    const refs: TableRef[] = [];
    const add = (n: unknown, on?: unknown) => {
      const r = this.tableRef(n, cteNames, on);
      if (r) refs.push(r);
    };
    const froms = (from: unknown) => {
      if (isNode(from)) for (const f of (from['froms'] as unknown[] | undefined) ?? []) add(f);
    };

    if (q.kind === 'InsertQueryNode') {
      this.checkInsert(q, ws, cteNames);
      return;
    }
    if (q.kind === 'UpdateQueryNode') {
      add(q['table']);
      for (const u of (q['updates'] as unknown[] | undefined) ?? []) {
        const column = identifier((u as Node)['column']);
        const scoped = [
          q['table'],
          ...((q['joins'] as Node[] | undefined) ?? []).map((j) => j['table']),
        ]
          .map((t) => this.tableRef(t, cteNames))
          .some((r) => r?.scopeColumn === column);
        if (scoped)
          throw new TenantScopeError(`update may not change tenant column "${String(column)}"`);
      }
    }
    froms(q['from']);
    froms(q['using']);
    for (const j of (q['joins'] as Node[] | undefined) ?? []) add(j['table'], j['on']);

    const whereConjuncts = scopedConjuncts(q['where'], ws);
    const tableCount = refs.length;
    for (const ref of refs) {
      const candidates = [...whereConjuncts, ...(ref.on ? scopedConjuncts(ref.on, ws) : [])];
      const ok = candidates.some(
        (c) =>
          c.column === ref.scopeColumn &&
          (c.qualifier === ref.alias ||
            c.qualifier === ref.name ||
            (c.qualifier === undefined && tableCount === 1)),
      );
      if (!ok) {
        throw new TenantScopeError(
          `query on "${ref.name}" must filter ${ref.alias}.${ref.scopeColumn} = current workspace (top-level AND)`,
        );
      }
    }
  }

  private checkInsert(q: Node, ws: string, cteNames: ReadonlySet<string>): void {
    const ref = this.tableRef(q['into'], cteNames);
    if (!ref) return;
    const columns = ((q['columns'] as unknown[] | undefined) ?? []).map(identifier);
    const index = columns.indexOf(ref.scopeColumn);
    const values = q['values'];
    if (index < 0 || kindOf(values) !== 'ValuesNode') {
      throw new TenantScopeError(
        `insert into "${ref.name}" must set ${ref.scopeColumn} on every row`,
      );
    }
    for (const row of ((values as Node)['values'] as Node[] | undefined) ?? []) {
      const cells = row['values'] as unknown[];
      const cell = cells[index];
      const value =
        row.kind === 'PrimitiveValueListNode' ? cell : isNode(cell) ? cell['value'] : undefined;
      if (value !== ws) {
        throw new TenantScopeError(`insert into "${ref.name}" must use the current workspace`);
      }
    }
    const dup = q['onDuplicateKey'];
    if (isNode(dup)) {
      for (const u of (dup['updates'] as Node[] | undefined) ?? []) {
        if (identifier(u['column']) === ref.scopeColumn) {
          throw new TenantScopeError(`upsert may not change tenant column "${ref.scopeColumn}"`);
        }
      }
    }
  }
}
