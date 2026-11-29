import { afterEach, describe, expect, it } from 'vitest';
import {
  currentScope,
  runAsSystem,
  runInTenant,
  setSystemScopeAuditor,
  TenantScopeError,
  toWorkspaceId,
  type SystemScopeAudit,
} from '../../src/infra/tenancy/context.js';
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from 'kysely';
import type { Database } from '../../src/infra/mysql/db.js';
import { resolveThenEnterTenant } from '../../src/infra/tenancy/system-lookup.js';

const A = toWorkspaceId('01JDZ0000000000000000000AA');
let audits: SystemScopeAudit[] = [];
const previous = setSystemScopeAuditor((e) => audits.push(e));
afterEach(() => {
  audits = [];
});
// Restore the silent sink for other files in the same worker.
process.on('exit', () => setSystemScopeAuditor(previous));

describe('system scope audit (N4)', () => {
  it('records reason and call site for every entry', () => {
    runAsSystem('nightly retention purge', () => 1);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.reason).toBe('nightly retention purge');
    expect(audits[0]?.caller).toMatch(/system-scope\.test\.ts:\d+$/);
  });

  it('carries the request id and the enclosing workspace when entered from a tenant scope', () => {
    runInTenant({ workspaceId: A, requestId: 'req-42' }, () => {
      runAsSystem('lookup api key owner', () => {
        expect(currentScope()).toEqual({ kind: 'system', reason: 'lookup api key owner' });
      });
    });
    expect(audits[0]).toMatchObject({ requestId: 'req-42', outerWorkspaceId: A });
    runAsSystem('explicit id', () => 1, { requestId: 'req-7' });
    expect(audits[1]?.requestId).toBe('req-7');
  });

  it('requires a reason', () => {
    expect(() => runAsSystem('  ', () => 1)).toThrow(TenantScopeError);
    expect(audits).toEqual([]);
  });
});

describe('resolveThenEnterTenant (F3)', () => {
  // DummyDriver: every query returns no rows, so lookups resolve to "not found".
  const empty = new Kysely<Database>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
  });

  it('runs only the declarative lookup in system scope and audits the real caller', async () => {
    const result = await resolveThenEnterTenant(
      empty,
      { by: 'apiKeyHash', value: Buffer.alloc(32), reason: 'resolve workspace by api key hash' },
      () => 'never',
      { requestId: 'req-1' },
    );
    expect(result).toBeUndefined();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      reason: 'resolve workspace by api key hash',
      requestId: 'req-1',
    });
    expect(audits[0]?.caller).toMatch(/system-scope\.test\.ts:\d+$/);
  });

  it('rejects a value of the wrong type and a missing reason', async () => {
    await expect(
      resolveThenEnterTenant(
        empty,
        { by: 'inviteTokenHash', value: 'text', reason: 'invite' },
        () => 1,
      ),
    ).rejects.toThrow(TenantScopeError);
    await expect(
      resolveThenEnterTenant(empty, { by: 'workspaceSlug', value: 'acme', reason: ' ' }, () => 1),
    ).rejects.toThrow(TenantScopeError);
  });
});
