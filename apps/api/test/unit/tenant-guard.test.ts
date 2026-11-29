import {
  DummyDriver,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  sql,
  type Generated,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { TenantGuardPlugin } from '../../src/infra/mysql/tenant-guard.js';
import {
  runAsSystem,
  runInTenant,
  TenantScopeError,
  toWorkspaceId,
} from '../../src/infra/tenancy/context.js';

interface DB {
  workspaces: { id: string; name: string };
  memberships: { workspace_id: string; user_id: string; role: string };
  api_keys: { id: Generated<number>; workspace_id: string; name: string };
  users: { id: string; email: string };
  mystery: { id: string };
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
const B = toWorkspaceId('01JDZ0000000000000000000BB');
const inA = <T>(fn: () => T) => runInTenant({ workspaceId: A }, fn);
const rejects = (fn: () => unknown, msg?: RegExp) => {
  expect(fn).toThrow(TenantScopeError);
  if (msg) expect(fn).toThrow(msg);
};

describe('TenantGuardPlugin (Kysely)', () => {
  it('allows correctly scoped selects, updates, deletes and inserts', () => {
    inA(() => {
      expect(
        db.selectFrom('memberships').selectAll().where('workspace_id', '=', A).compile().sql,
      ).toContain('where `workspace_id` = ?');
      db.selectFrom('memberships as m')
        .innerJoin('api_keys as k', (j) =>
          j.onRef('k.workspace_id', '=', 'm.workspace_id').on('k.workspace_id', '=', A),
        )
        .selectAll()
        .where('m.workspace_id', '=', A)
        .compile();
      db.updateTable('api_keys')
        .set({ name: 'n' })
        .where('workspace_id', '=', A)
        .where('id', '=', 1)
        .compile();
      db.deleteFrom('memberships')
        .where('user_id', '=', 'u')
        .where('workspace_id', '=', A)
        .compile();
      db.insertInto('api_keys')
        .values([
          { workspace_id: A, name: 'a' },
          { workspace_id: A, name: 'b' },
        ])
        .compile();
      db.selectFrom('workspaces').select('name').where('id', '=', A).compile();
      db.selectFrom('users').selectAll().where('email', '=', 'x@y.z').compile(); // global table
    });
  });

  it('rejects tenant tables outside any scope', () => {
    rejects(
      () => db.selectFrom('memberships').selectAll().where('workspace_id', '=', A).compile(),
      /outside a tenant scope/,
    );
    expect(() => db.selectFrom('users').selectAll().compile()).not.toThrow();
  });

  it('rejects a missing predicate and a predicate for another workspace', () => {
    inA(() => {
      rejects(() => db.selectFrom('memberships').selectAll().compile());
      rejects(() =>
        db.selectFrom('memberships').selectAll().where('workspace_id', '=', B).compile(),
      );
      rejects(() => db.deleteFrom('memberships').where('user_id', '=', 'u').compile());
      rejects(() => db.updateTable('api_keys').set({ name: 'n' }).compile());
    });
  });

  it('rejects OR, IN and non-equality bypasses', () => {
    inA(() => {
      rejects(() =>
        db
          .selectFrom('memberships')
          .selectAll()
          .where((eb) => eb.or([eb('workspace_id', '=', A), eb('user_id', '=', 'u')]))
          .compile(),
      );
      rejects(() =>
        db.selectFrom('memberships').selectAll().where('workspace_id', 'in', [A, B]).compile(),
      );
      rejects(() =>
        db.selectFrom('memberships').selectAll().where('workspace_id', '!=', B).compile(),
      );
      rejects(() =>
        db.selectFrom('memberships').selectAll().where('workspace_id', 'like', '%').compile(),
      );
    });
  });

  it('requires each joined tenant table to be scoped, and qualifies ambiguous predicates', () => {
    inA(() => {
      rejects(
        () =>
          db
            .selectFrom('memberships as m')
            .innerJoin('api_keys as k', 'k.name', 'm.role')
            .selectAll()
            .where('m.workspace_id', '=', A)
            .compile(),
        /api_keys/,
      );
      rejects(() =>
        db
          .selectFrom('memberships as m')
          .innerJoin('api_keys as k', 'k.workspace_id', 'm.workspace_id')
          .selectAll()
          .where('workspace_id' as 'm.workspace_id', '=', A)
          .compile(),
      );
    });
  });

  it('checks subqueries independently', () => {
    inA(() => {
      rejects(
        () =>
          db
            .selectFrom('memberships')
            .select((eb) => eb.selectFrom('api_keys').select('name').limit(1).as('leak'))
            .where('workspace_id', '=', A)
            .compile(),
        /api_keys/,
      );
      rejects(() =>
        db
          .selectFrom('users')
          .selectAll()
          .where('id', 'in', (eb) => eb.selectFrom('memberships').select('user_id'))
          .compile(),
      );
    });
  });

  it('rejects inserts and upserts that target another workspace or omit the scope column', () => {
    inA(() => {
      rejects(() => db.insertInto('api_keys').values({ workspace_id: B, name: 'x' }).compile());
      rejects(() =>
        db
          .insertInto('api_keys')
          .values([
            { workspace_id: A, name: 'a' },
            { workspace_id: B, name: 'b' },
          ])
          .compile(),
      );
      rejects(() =>
        db
          .insertInto('api_keys')
          .values({ name: 'x' } as never)
          .compile(),
      );
      rejects(() =>
        db
          .insertInto('api_keys')
          .values({ workspace_id: A, name: 'x' })
          .onDuplicateKeyUpdate({ workspace_id: B })
          .compile(),
      );
      rejects(() =>
        db
          .insertInto('api_keys')
          .columns(['workspace_id', 'name'])
          .expression((eb) =>
            eb
              .selectFrom('api_keys')
              .select(['workspace_id', 'name'])
              .where('workspace_id', '=', A),
          )
          .compile(),
      );
    });
  });

  it('rejects updates that move rows to another workspace', () => {
    inA(() => {
      rejects(
        () =>
          db
            .updateTable('api_keys')
            .set({ workspace_id: B })
            .where('workspace_id', '=', A)
            .compile(),
        /tenant column/,
      );
    });
  });

  it('rejects raw SQL in tenant scope and outside any scope', () => {
    inA(() => {
      rejects(() => sql`select * from api_keys`.compile(db), /raw SQL/);
      rejects(
        () =>
          db
            .selectFrom('memberships')
            .select(sql<string>`(select name from api_keys limit 1)`.as('x'))
            .where('workspace_id', '=', A)
            .compile(),
        /raw SQL/,
      );
    });
    rejects(() => sql`select 1`.compile(db), /raw SQL/);
  });

  it('rejects a CTE that shadows a tenant table name (N2)', () => {
    inA(() => {
      rejects(
        () =>
          db
            .with('memberships', (qb) => qb.selectFrom('memberships').selectAll())
            .selectFrom('memberships')
            .selectAll()
            .compile(),
        /shadows a registered table/,
      );
      rejects(
        () =>
          db
            .with('users', (qb) =>
              qb.selectFrom('api_keys').select('name').where('workspace_id', '=', A),
            )
            .selectFrom('users')
            .selectAll()
            .compile(),
        /shadows a registered table/,
      );
    });
    rejects(() =>
      db
        .with('memberships', (qb) => qb.selectFrom('users').selectAll())
        .selectFrom('memberships')
        .selectAll()
        .compile(),
    );
  });

  it('still allows a non-shadowing CTE whose body is scoped', () => {
    inA(() => {
      expect(() =>
        db
          .with('mine', (qb) =>
            qb.selectFrom('memberships').select('user_id').where('workspace_id', '=', A),
          )
          .selectFrom('mine')
          .selectAll()
          .compile(),
      ).not.toThrow();
      rejects(() =>
        db
          .with('mine', (qb) => qb.selectFrom('memberships').select('user_id'))
          .selectFrom('mine')
          .selectAll()
          .compile(),
      );
    });
  });

  it('rejects unclassified tables (fail closed)', () => {
    rejects(() => db.selectFrom('mystery').selectAll().compile(), /not classified/);
  });

  it('rejects DDL in tenant scope', () => {
    inA(() => {
      rejects(() => db.schema.createTable('x').addColumn('id', 'integer').compile());
    });
  });

  it('allows anything in an explicit system scope', () => {
    runAsSystem('test: maintenance', () => {
      expect(() => db.selectFrom('memberships').selectAll().compile()).not.toThrow();
      expect(() => sql`select 1`.compile(db)).not.toThrow();
      expect(() => db.selectFrom('mystery').selectAll().compile()).not.toThrow();
    });
  });

  it('refuses to switch workspace inside a tenant scope', () => {
    expect(() => inA(() => runInTenant({ workspaceId: B }, () => 1))).toThrow(TenantScopeError);
    expect(() => toWorkspaceId('not-a-ulid')).toThrow(TenantScopeError);
    expect(() => runAsSystem(' ', () => 1)).toThrow(TenantScopeError);
  });
});
