import { describe, expect, it } from 'vitest';
import { parseAiConfig } from '../../src/config/ai-config.js';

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

  it('needs Cloudflare credentials for Workers AI generation and validates values', () => {
    expect(issues({ AI_WORKERS_AI_ENABLED: 'true' }).join()).toContain('CLOUDFLARE');
    expect(issues({ GROQ_API_KEY: 'gsk_with whitespace_0123456789' }).join()).toContain(
      'whitespace',
    );
    expect(issues({ GROQ_MODEL: 'bad model!' }).join()).toContain('GROQ_MODEL');
    expect(issues({ AI_DAILY_BUDGET_GROQ: '0' }).join()).toContain('AI_DAILY_BUDGET_GROQ');
  });
});
