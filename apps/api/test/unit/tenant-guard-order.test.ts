/* eslint-disable @typescript-eslint/no-deprecated -- the deprecated orderBy(expr, Expression) overload is exactly the attack surface under test */
import {
  DummyDriver,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  sql,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { TenantGuardPlugin } from '../../src/infra/mysql/tenant-guard.js';
import { runInTenant, TenantScopeError, toWorkspaceId } from '../../src/infra/tenancy/context.js';

/**
 * ORDER BY in the tenant guard (Phase 2 review M7, approved 29-11-2026): only a parameter-free
 * `asc` / `desc` keyword is accepted in an order-by item's direction slot; everything else that
 * is raw SQL is still rejected, and the ordered expression itself is still checked.
 */
interface DB {
  memberships: { workspace_id: string; user_id: string; role: string };
  api_keys: { id: string; workspace_id: string; name: string };
  users: { id: string; email: string };
}

const db = new Kysely<DB>({
  dialect: {
    createAdapter: () => new MysqlAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new MysqlIntrospector(k),
    createQueryCompiler: () => new MysqlQueryCompiler(),
  },
  plugins: [new TenantGuardPlugin()],
});

const A = toWorkspaceId('01JDZ0000000000000000000AA');
const inA = <T>(fn: () => T) => runInTenant({ workspaceId: A }, fn);
const members = () =>
  db.selectFrom('memberships').selectAll().where('memberships.workspace_id', '=', A);
const accepts = (fn: () => { sql: string }) => inA(() => fn().sql);
const rejects = (fn: () => unknown, msg?: RegExp) => {
  expect(() => inA(fn)).toThrow(TenantScopeError);
  if (msg) expect(() => inA(fn)).toThrow(msg);
};

describe('tenant guard: ORDER BY direction allowlist', () => {
  it('accepts asc, desc, the builder callbacks, several items and the deprecated string form', () => {
    expect(accepts(() => members().orderBy('memberships.user_id', 'desc').compile())).toMatch(
      /order by `memberships`\.`user_id` desc$/,
    );
    expect(accepts(() => members().orderBy('memberships.user_id', 'asc').compile())).toMatch(
      /asc$/,
    );
    expect(
      accepts(() =>
        members()
          .orderBy('memberships.role', (ob) => ob.desc())
          .orderBy('memberships.user_id', (ob) => ob.asc())
          .compile(),
      ),
    ).toMatch(/`role` desc, `memberships`\.`user_id` asc$/);
    expect(accepts(() => members().orderBy('memberships.user_id').compile())).toMatch(/`user_id`$/);
    // NULLS FIRST/LAST and COLLATE are fixed builder output (a string flag / an identifier).
    expect(
      accepts(() =>
        members()
          .orderBy('memberships.user_id', (ob) => ob.desc().nullsLast())
          .compile(),
      ),
    ).toMatch(/desc nulls last$/);
    // A literal parameter-free keyword is the same node the builder makes.
    expect(
      accepts(() =>
        members()
          .orderBy('memberships.user_id', sql`DESC`)
          .compile(),
      ),
    ).toMatch(/DESC$/);
  });

  it('works outside a tenant scope on global tables', () => {
    expect(db.selectFrom('users').selectAll().orderBy('users.id', 'desc').compile().sql).toMatch(
      /desc$/,
    );
  });

  it('rejects injection attempts in the direction slot', () => {
    const dir = /order direction must be asc or desc/;
    rejects(
      () =>
        members()
          .orderBy('memberships.user_id', sql`desc, (select 1)`)
          .compile(),
      dir,
    );
    rejects(
      () => members().orderBy('memberships.user_id', sql.raw('desc; drop table users')).compile(),
      dir,
    );
    rejects(
      () =>
        members()
          .orderBy('memberships.user_id', sql`desc nulls first`)
          .compile(),
      dir,
    );
    rejects(
      () =>
        members()
          .orderBy('memberships.user_id', sql`descending`)
          .compile(),
      dir,
    );
    rejects(
      () =>
        members()
          .orderBy('memberships.user_id', sql`${'desc'}`)
          .compile(),
      dir,
    );
    rejects(
      () =>
        members()
          .orderBy('memberships.user_id', sql`asc ${sql.raw('')}`)
          .compile(),
      dir,
    );
    rejects(
      () => members().orderBy('memberships.user_id', sql.ref('memberships.role')).compile(),
      dir,
    );
  });

  it('still checks the ordered expression: raw SQL and unscoped subqueries are rejected', () => {
    rejects(
      () =>
        members()
          .orderBy(sql`user_id`)
          .compile(),
      /raw SQL/,
    );
    rejects(
      () =>
        members()
          .orderBy(sql`user_id`, 'desc')
          .compile(),
      /raw SQL/,
    );
    rejects(
      () =>
        members()
          .orderBy((eb) => eb.selectFrom('api_keys').select('api_keys.name').limit(1), 'desc')
          .compile(),
      /api_keys/,
    );
    // Scoped subquery in the ordered expression is fine.
    expect(
      accepts(() =>
        members()
          .orderBy(
            (eb) =>
              eb
                .selectFrom('api_keys')
                .select('api_keys.name')
                .where('api_keys.workspace_id', '=', A)
                .limit(1),
            'desc',
          )
          .compile(),
      ),
    ).toMatch(/desc$/);
  });

  it('rejects a hand-built nulls value other than first/last (RL1)', () => {
    const plugin = new TenantGuardPlugin();
    const node = inA(() =>
      members()
        .orderBy('memberships.user_id', (ob) => ob.desc().nullsLast())
        .toOperationNode(),
    );
    const tamper = (value: string) => {
      const clone = JSON.parse(JSON.stringify(node)) as {
        orderBy: { items: { nulls?: string }[] };
      };
      const item = clone.orderBy.items[0];
      if (item) item.nulls = value;
      return clone;
    };
    const transform = (n: unknown) => () =>
      inA(() =>
        plugin.transformQuery({ node: n, queryId: { queryId: 'q' } } as unknown as Parameters<
          TenantGuardPlugin['transformQuery']
        >[0]),
      );
    expect(transform(tamper('last'))).not.toThrow();
    expect(transform(tamper('first, (select 1)'))).toThrow(/order nulls must be first or last/);
  });

  it('still rejects raw SQL anywhere else', () => {
    rejects(
      () =>
        members()
          .where(sql<boolean>`1 = 1`)
          .orderBy('memberships.user_id', 'desc')
          .compile(),
      /raw SQL/,
    );
    rejects(
      () =>
        members()
          .select(sql`now()`.as('t'))
          .orderBy('memberships.user_id', 'desc')
          .compile(),
      /raw SQL/,
    );
  });
});
