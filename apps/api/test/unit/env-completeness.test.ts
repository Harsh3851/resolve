import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ENV_KEYS } from '../../src/config/config.js';

/**
 * Phase 9 config completeness: every environment variable the API reads (the zod schemas in
 * src/config) is documented in .env.example, present in render.yaml and passed by the compose
 * stack, and secrets are never committed as values. A new variable that is not added everywhere
 * fails this test.
 */
const root = (p: string) => fileURLToPath(new URL(`../../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(root(p), 'utf8');

/** Development/test-only switches: refused or meaningless in production. */
const DEV_TEST_ONLY: Readonly<Record<string, string>> = {
  AUTH_RATE_LIMIT_SCALE: 'test-only, refused unless NODE_ENV=test',
  MAIL_NEW_ACCOUNT_SCALE: 'test-only, refused unless NODE_ENV=test',
  AI_REPLAY_CASSETTES: 'test-only, refused unless NODE_ENV=test',
  MAIL_OUTBOX_PATH: 'dev mail transport; production requires SMTP',
  EMBEDDINGS_MODEL_CACHE: 'in-process model; production refuses it',
  EMBEDDINGS_MODEL_DOWNLOAD: 'in-process model; production refuses it',
  IMAP_TLS_REJECT_UNAUTHORIZED: 'local test IMAP servers only',
};
/** Not set on Render, for the reason given. */
const RENDER_EXCLUDED: Readonly<Record<string, string>> = {
  ...DEV_TEST_ONLY,
  PORT: 'Render injects PORT',
  CORS_ALLOW_HTTP: 'plain-http origins are for the local compose stack only',
  MONGO_ALLOW_PLAINTEXT: 'Atlas requires TLS',
  MYSQL_ALLOW_PLAINTEXT: 'TiDB requires TLS',
  MIGRATION_MYSQL_USER:
    'migrations run separately with the DDL user, never on the API host (RS-M4)',
  MIGRATION_MYSQL_PASSWORD: 'migrations run separately with the DDL user, never on the API host',
};
/** Secrets: never a committed value (render: sync: false; compose: from .env). */
const SECRETS = [
  'ACCESS_TOKEN_SECRET',
  'ACCESS_TOKEN_PREVIOUS_SECRET',
  'CSRF_SECRET',
  'PROXY_SHARED_SECRET',
  'ENCRYPTION_KEYS',
  'MYSQL_PASSWORD',
  'MONGO_URI',
  'SMTP_PASSWORD',
  'SMTP_FALLBACK_PASSWORD',
  'IMAP_PASSWORD',
  'GROQ_API_KEY',
  'GEMINI_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'OPERATOR_TOKENS',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
];

function renderVars(): Map<string, { value: string | null; sync: boolean }> {
  const out = new Map<string, { value: string | null; sync: boolean }>();
  const lines = read('render.yaml').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const key = /^\s+- key: ([A-Z0-9_]+)\s*$/.exec(lines[i] ?? '')?.[1];
    if (!key) continue;
    const next = lines[i + 1] ?? '';
    const value = /^\s+value: (.*)$/.exec(next)?.[1] ?? null;
    out.set(key, { value, sync: /^\s+sync: false\s*$/.test(next) });
  }
  return out;
}

function composeApiEnv(): Map<string, string | null> {
  const text = read('docker-compose.yml');
  const block = text.slice(text.indexOf('x-api-env'), text.indexOf('\nservices:'));
  const out = new Map<string, string | null>();
  for (const m of block.matchAll(/^ {2}([A-Z][A-Z0-9_]+):[ \t]*(.*)$/gm)) {
    const value = (m[2] ?? '').trim();
    out.set(m[1] ?? '', value === '' ? null : value);
  }
  return out;
}

describe('environment variables are complete everywhere (Phase 9)', () => {
  it('reads a sane set of variables', () => {
    expect(ENV_KEYS.length).toBeGreaterThan(80);
    expect(ENV_KEYS).toEqual(
      expect.arrayContaining(['MONGO_URI', 'GROQ_API_KEY', 'KB_VECTOR_CACHE_MB']),
    );
  });

  it('documents every variable in .env.example (and nothing unknown)', () => {
    const documented = new Set(
      [...read('.env.example').matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1] ?? ''),
    );
    expect(ENV_KEYS.filter((k) => !documented.has(k))).toEqual([]);
    const known = new Set([...ENV_KEYS, 'MYSQL_TEST_DATABASE']);
    expect([...documented].filter((k) => !known.has(k))).toEqual([]);
  });

  it('lists every production variable in render.yaml, secrets only as sync: false', () => {
    const render = renderVars();
    const expected = ENV_KEYS.filter((k) => !(k in RENDER_EXCLUDED));
    expect(expected.filter((k) => !render.has(k))).toEqual([]);
    expect([...render.keys()].filter((k) => k in DEV_TEST_ONLY)).toEqual([]);
    for (const k of SECRETS) {
      const v = render.get(k);
      expect(v, k).toBeDefined();
      expect({ k, sync: v?.sync, value: v?.value }).toEqual({ k, sync: true, value: null });
    }
    // Production posture that the config cannot infer.
    expect(render.get('NODE_ENV')?.value).toBe('production');
    expect(render.get('MYSQL_SSL_MODE')?.value).toBe('verify-identity');
    expect(render.get('EMBEDDINGS_PROVIDER')?.value).toBe('workers-ai');
    expect(render.get('NODE_OPTIONS')?.value).toBe('--max-old-space-size=400');
    // Render free blocks outbound SMTP ports: mail must go out over the Gmail API (ADR-0020).
    expect(render.get('MAIL_TRANSPORT')?.value).toBe('gmail_api');
    for (const k of ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']) {
      expect(render.get(k)?.sync, k).toBe(true);
    }
  });

  it('passes every non-test variable to the compose API service, secrets from .env', () => {
    const compose = composeApiEnv();
    expect(ENV_KEYS.filter((k) => !(k in DEV_TEST_ONLY) && !compose.has(k))).toEqual([]);
    for (const k of SECRETS) {
      const v = compose.get(k);
      // A literal secret would be committed: only ${...} interpolation or pass-through.
      expect(v === null || v?.includes('${'), k).toBe(true);
    }
  });

  it('the CI compose job uses this compose file and sets every variable it requires', () => {
    const compose = read('docker-compose.yml');
    const required = new Set([...compose.matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((m) => m[1] ?? ''));
    const ci = read('.github/workflows/ci.yml');
    const job = ci.slice(ci.indexOf('compose-smoke:'));
    expect(job).toContain('docker compose -f docker-compose.yml');
    for (const k of required) expect(job, k).toMatch(new RegExp(`\\n\\s+${k}: `));
  });
});
