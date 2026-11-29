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

describe('resolveThenEnterTenant', () => {
  it('looks up in an audited system scope, then runs in the tenant scope', async () => {
    const seen: unknown[] = [];
    const result = await resolveThenEnterTenant(
      'resolve workspace by api key hash',
      async () => {
        seen.push(currentScope()?.kind);
        return Promise.resolve(A);
      },
      () => {
        const scope = currentScope();
        return scope?.kind === 'tenant' ? scope.workspaceId : 'none';
      },
      { requestId: 'req-1' },
    );
    expect(seen).toEqual(['system']);
    expect(result).toBe(A);
    expect(audits.map((a) => a.reason)).toEqual(['resolve workspace by api key hash']);
  });

  it('returns undefined when nothing is found and rejects malformed ids', async () => {
    await expect(
      resolveThenEnterTenant(
        'lookup',
        () => Promise.resolve(undefined),
        () => 'never',
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveThenEnterTenant(
        'lookup',
        () => Promise.resolve('not-a-ulid'),
        () => 'never',
      ),
    ).rejects.toThrow(TenantScopeError);
  });
});
