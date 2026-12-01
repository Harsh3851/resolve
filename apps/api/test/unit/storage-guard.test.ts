import { describe, expect, it } from 'vitest';
import { PlatformStorageGuard } from '../../src/infra/storage/platform-guard.js';
import { CHARGED_COLLECTIONS } from '../../src/infra/storage/storage-quota.js';

describe('platform storage guard (RS-H2)', () => {
  const make = (values: (number | Error)[]) => {
    const alerts: string[] = [];
    let i = 0;
    const guard = new PlatformStorageGuard(
      () => {
        const v = values[Math.min(i++, values.length - 1)];
        return v instanceof Error ? Promise.reject(v) : Promise.resolve(v ?? 0);
      },
      { platformBytes: 1000, admissionRatio: 0.8, readOnlyRatio: 0.95 },
      undefined,
      (key) => alerts.push(key),
    );
    return { guard, alerts };
  };

  it('moves between ok, admission and read-only and alerts once per transition', async () => {
    const { guard, alerts } = make([100, 810, 820, 960, 500]);
    expect(await guard.check()).toBe('ok');
    expect(await guard.check()).toBe('admission');
    expect(await guard.check()).toBe('admission');
    expect(guard.admits('verified')).toBe(true);
    expect(guard.admits('unverified')).toBe(false);
    expect(guard.admits('demo')).toBe(false);
    expect(guard.admitsNewTenants()).toBe(false);
    expect(await guard.check()).toBe('read_only');
    expect(guard.admits('verified')).toBe(false);
    expect(await guard.check()).toBe('ok');
    expect(guard.admitsNewTenants()).toBe(true);
    expect(alerts).toEqual(['storage:admission', 'storage:read_only', 'storage:ok']);
  });

  it('keeps the last state when the measurement fails', async () => {
    const { guard } = make([900, new Error('dbStats denied')]);
    expect(await guard.check()).toBe('admission');
    expect(await guard.check()).toBe('admission');
    expect(guard.snapshot().usedBytes).toBe(900);
  });

  it('charges every growing tenant content collection', () => {
    for (const c of ['messages', 'tickets', 'ai_calls', 'ai_drafts', 'kb_documents', 'kb_chunks'])
      expect(CHARGED_COLLECTIONS.has(c)).toBe(true);
  });
});
