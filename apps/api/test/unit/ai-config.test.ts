import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAiConfig } from '../../src/config/ai-config.js';
import { providersFromConfig } from '../../src/modules/ai/compose.js';
import { cassetteKey, ReplayProvider } from '../../src/modules/ai/providers/replay.js';

/** AI provider configuration: optional keys, Gemini off unless enabled, production guard. */
const KEY = 'gsk_test_key_0123456789abcdef';
const GEMINI = 'AQ.test-key-0123456789abcdef';

function issues(env: Record<string, string>): string[] {
  const r = parseAiConfig(env);
  return r.ok ? [] : r.issues;
}

describe('AI config', () => {
  it('boots with no keys (manual mode) and defaults the draft model ladder only with Groq', () => {
    const none = parseAiConfig({});
    expect(none.ok && none.config.providers).toEqual({ groq: null, gemini: null, workersAi: null });
    expect(none.ok && none.config.draftModels).toEqual({});
    const groq = parseAiConfig({ GROQ_API_KEY: KEY });
    expect(groq.ok && groq.config.draftModels).toEqual({ groq: ['openai/gpt-oss-120b'] });
    const off = parseAiConfig({ GROQ_API_KEY: KEY, GROQ_DRAFT_MODEL: 'none' });
    expect(off.ok && off.config.draftModels).toEqual({});
  });

  it('ignores a Gemini key unless AI_GEMINI_ENABLED=true', () => {
    const ignored = parseAiConfig({ GEMINI_API_KEY: GEMINI });
    expect(ignored.ok && ignored.config.providers.gemini).toBeNull();
    const on = parseAiConfig({ GEMINI_API_KEY: GEMINI, AI_GEMINI_ENABLED: 'true' });
    expect(on.ok && on.config.providers.gemini?.model).toBe('gemini-3.1-flash-lite');
    expect(issues({ AI_GEMINI_ENABLED: 'true' }).join()).toContain('GEMINI_API_KEY');
  });

  it('refuses Gemini in production unless the paid tier is confirmed', () => {
    const prod = { NODE_ENV: 'production', GEMINI_API_KEY: GEMINI, AI_GEMINI_ENABLED: 'true' };
    expect(issues(prod).join()).toContain('AI_GEMINI_PAID_TIER');
    expect(issues({ ...prod, AI_GEMINI_PAID_TIER: 'true' })).toEqual([]);
  });

  it('keeps tenant AI off in production unless the operator allows it (RS-M6)', () => {
    const allowed = (env: Record<string, string>) => {
      const r = parseAiConfig(env);
      return r.ok ? r.config.tenantEnableAllowed : 'invalid';
    };
    expect(allowed({ NODE_ENV: 'production' })).toBe(false);
    expect(allowed({ NODE_ENV: 'production', AI_TENANT_ENABLE_ALLOWED: 'true' })).toBe(true);
    expect(allowed({ NODE_ENV: 'development' })).toBe(true);
    expect(allowed({ NODE_ENV: 'test' })).toBe(true);
    expect(allowed({ NODE_ENV: 'development', AI_TENANT_ENABLE_ALLOWED: 'false' })).toBe(false);
    expect(allowed({ AI_TENANT_ENABLE_ALLOWED: 'yes' })).toBe('invalid');
  });

  it('needs Cloudflare credentials for Workers AI generation and validates values', () => {
    expect(issues({ AI_WORKERS_AI_ENABLED: 'true' }).join()).toContain('CLOUDFLARE');
    expect(issues({ GROQ_API_KEY: 'gsk_with whitespace_0123456789' }).join()).toContain(
      'whitespace',
    );
    expect(issues({ GROQ_MODEL: 'bad model!' }).join()).toContain('GROQ_MODEL');
    expect(issues({ AI_DAILY_BUDGET_GROQ: '0' }).join()).toContain('AI_DAILY_BUDGET_GROQ');
  });
});

describe('test-only replay provider', () => {
  it('is refused outside NODE_ENV=test and replays recorded or default output', async () => {
    expect(issues({ AI_REPLAY_CASSETTES: '/tmp/x' }).join()).toContain('NODE_ENV=test');
    expect(issues({ NODE_ENV: 'production', AI_REPLAY_CASSETTES: '/tmp/x' }).join()).toContain(
      'NODE_ENV=test',
    );
    const dir = mkdtempSync(join(tmpdir(), 'replay-'));
    const req = {
      system: 'You are the triage classifier',
      messages: [],
      json: true,
      maxTokens: 1,
      temperature: 0,
    };
    const triage = {
      category: 'billing',
      priority: 'normal',
      sentiment: 'neutral',
      language: 'en',
      summary: 's',
      confidence: { category: 0.9, priority: 0.9, sentiment: 0.9, language: 1 },
      injection: false,
    };
    writeFileSync(join(dir, 'triage.json'), JSON.stringify(triage));
    writeFileSync(
      join(dir, 'cassettes.json'),
      JSON.stringify({
        [cassetteKey('replay', { ...req, system: 'exact' })]: { text: '{"exact":true}' },
      }),
    );
    const cfg = parseAiConfig({ NODE_ENV: 'test', AI_REPLAY_CASSETTES: dir });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;
    const [p] = providersFromConfig(cfg.config);
    expect((await p?.complete(req, new AbortController().signal))?.text).toBe(
      JSON.stringify(triage),
    );
    expect(
      (await p?.complete({ ...req, system: 'exact' }, new AbortController().signal))?.text,
    ).toBe('{"exact":true}');
    await expect(
      p?.complete({ ...req, system: 'other' }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'bad_request' });
  });
});

describe('replay fixtures are checked at boot', () => {
  it('refuses stale prompt versions and default files in an old format', () => {
    const stale = mkdtempSync(join(tmpdir(), 'replay-'));
    writeFileSync(join(stale, 'meta.json'), JSON.stringify({ draft: 'draft-v1' }));
    expect(() => new ReplayProvider(stale)).toThrow(/re-record/);
    const old = mkdtempSync(join(tmpdir(), 'replay-'));
    writeFileSync(join(old, 'draft.json'), JSON.stringify({ needsHuman: false }));
    expect(() => new ReplayProvider(old)).toThrow(/draft output schema/);
  });
});
