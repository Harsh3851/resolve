import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/config.js';
import { DEFAULT_DEMO_LIMITS, demoLimitsFromEnv } from '../../src/modules/demo/config.js';

const base = {
  MYSQL_HOST: '127.0.0.1',
  MYSQL_USER: 'resolve',
  MYSQL_DATABASE: 'resolve',
  MONGO_URI: 'mongodb://127.0.0.1:27018/resolve?replicaSet=rs0',
};

function issuesOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.issues;
    throw err;
  }
  throw new Error('expected ConfigError');
}

describe('loadConfig', () => {
  it('applies defaults for a minimal development environment', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      env: 'development',
      host: '127.0.0.1',
      port: 3000,
      trustProxy: false,
      corsOrigins: [],
      rateLimit: { windowMs: 60_000, maxPerIp: 3_000 },
      drainDelayMs: 0,
      mysql: { port: 3306, password: '', poolSize: 10, ssl: { mode: 'disabled' } },
    });
  });

  it('parses lists, numbers and trust proxy hop counts', () => {
    const c = loadConfig({
      ...base,
      PORT: '8080',
      TRUST_PROXY: '1',
      CORS_ORIGINS: 'http://localhost:4200, https://app.example.com/',
    });
    expect(c.port).toBe(8080);
    expect(c.trustProxy).toBe(1);
    expect(c.corsOrigins).toEqual(['http://localhost:4200', 'https://app.example.com']);
  });

  it('reports every missing required variable at once', () => {
    const issues = issuesOf({});
    for (const key of ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DATABASE', 'MONGO_URI']) {
      expect(issues.some((i) => i.startsWith(`${key}:`))).toBe(true);
    }
  });

  it('rejects malformed values', () => {
    const issues = issuesOf({
      ...base,
      PORT: '70000',
      TRUST_PROXY: 'maybe',
      CORS_ORIGINS: 'not-a-url',
      MONGO_URI: 'http://mongo',
      MYSQL_DATABASE: 'resolve; drop',
    });
    expect(issues.map((i) => i.split(':')[0])).toEqual(
      expect.arrayContaining([
        'PORT',
        'TRUST_PROXY',
        'CORS_ORIGINS.0',
        'MONGO_URI',
        'MYSQL_DATABASE',
      ]),
    );
  });

  it('fails fast in production without CORS origins or a database password', () => {
    const issues = issuesOf({ ...prod, CORS_ORIGINS: undefined, MYSQL_PASSWORD: '' });
    expect(issues).toEqual(
      expect.arrayContaining([
        'CORS_ORIGINS: required in production',
        'MYSQL_PASSWORD: required in production (the variable is set but empty)',
      ]),
    );
  });

  const prod = {
    ...base,
    NODE_ENV: 'production',
    MYSQL_PASSWORD: 'x',
    MYSQL_SSL_MODE: 'verify-identity',
    MYSQL_SSL_CA: 'system',
    MONGO_URI: 'mongodb://app:pw@db1:27017/resolve?replicaSet=rs0&tls=true',
    CORS_ORIGINS: 'https://app.example.com',
    TRUST_PROXY: '1',
    PROXY_SHARED_SECRET: 'p'.repeat(40),
    APP_BASE_URL: 'https://app.example.com',
    ACCESS_TOKEN_SECRET: 'a'.repeat(40),
    CSRF_SECRET: 'b'.repeat(40),
    MAIL_TRANSPORT: 'smtp',
    SMTP_USER: 'support@example.com',
    SMTP_PASSWORD: 'app-password',
    MAIL_FROM: 'Resolve <support@example.com>',
    ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
  };

  it('accepts a hardened production configuration', () => {
    const c = loadConfig(prod);
    expect(c.drainDelayMs).toBe(5_000);
    expect(c.mysql.ssl).toEqual({ mode: 'verify-identity', ca: 'system' });
    expect(c.proxySecret).toBe('p'.repeat(40));
  });

  it('rejects plain-http CORS origins in production, including upper-case schemes (M1)', () => {
    for (const o of ['http://app.example.com', 'HTTP://evil.example', 'Http://evil.example:8443']) {
      expect(issuesOf({ ...prod, CORS_ORIGINS: o })).toEqual([
        'CORS_ORIGINS: must be https in production',
      ]);
    }
  });

  it('allows http origins in production only with the explicit CORS_ALLOW_HTTP opt-out', () => {
    expect(
      loadConfig({ ...prod, CORS_ORIGINS: 'http://localhost:8080', CORS_ALLOW_HTTP: 'true' })
        .corsOrigins,
    ).toEqual(['http://localhost:8080']);
  });

  it('rejects CORS entries that are not bare origins', () => {
    for (const o of [
      'https://app.example.com/path',
      'https://app.example.com?x=1',
      'https://app.example.com#f',
      'https://user:pw@app.example.com',
      'ftp://app.example.com',
      'app.example.com',
    ]) {
      expect(
        issuesOf({ ...base, CORS_ORIGINS: o }).some((i) => i.startsWith('CORS_ORIGINS.0')),
      ).toBe(true);
    }
  });

  it('hardens TRUST_PROXY (M2)', () => {
    expect(issuesOf({ ...prod, TRUST_PROXY: 'true' })[0]).toMatch(/^TRUST_PROXY:/);
    expect(loadConfig({ ...base, TRUST_PROXY: 'true' }).trustProxy).toBe(true); // dev only
    expect(loadConfig({ ...prod, TRUST_PROXY: '2' }).trustProxy).toBe(2);
    expect(
      loadConfig({ ...prod, TRUST_PROXY: 'loopback, 10.0.0.0/8, fd00::/8' }).trustProxy,
    ).toEqual(['loopback', '10.0.0.0/8', 'fd00::/8']);
    for (const bad of ['yes', '10.0.0.0/33', '300.1.1.1', 'loopback,evil', '-1']) {
      expect(issuesOf({ ...base, TRUST_PROXY: bad })[0]).toMatch(/^TRUST_PROXY:/);
    }
  });

  it('requires database transport security in production unless explicitly disabled (M16)', () => {
    expect(issuesOf({ ...prod, MYSQL_SSL_MODE: undefined })).toEqual([
      'MYSQL_SSL_MODE: must be verify-identity in production (certificate + hostname)',
    ]);
    // N6: TLS without certificate verification is never accepted in production.
    expect(issuesOf({ ...prod, MYSQL_SSL_MODE: 'required' })).toEqual([
      'MYSQL_SSL_MODE: must be verify-identity in production (certificate + hostname)',
    ]);
    expect(issuesOf({ ...prod, MYSQL_SSL_CA: undefined })).toEqual([
      'MYSQL_SSL_CA: required in production (CA bundle path or "system")',
    ]);
    expect(issuesOf({ ...prod, MYSQL_SSL_MODE: 'disabled' })).toEqual([
      'MYSQL_SSL_MODE: disabled requires the explicit MYSQL_ALLOW_PLAINTEXT=true opt-out',
    ]);
    // verify-full stays accepted as an alias.
    expect(loadConfig({ ...prod, MYSQL_SSL_MODE: 'verify-full' }).mysql.ssl.mode).toBe(
      'verify-identity',
    );
    expect(loadConfig({ ...base, MYSQL_SSL_MODE: 'verify-identity' }).mysql.ssl).toEqual({
      mode: 'verify-identity',
      ca: 'system',
    });
    expect(issuesOf({ ...prod, PROXY_SHARED_SECRET: undefined })).toEqual([
      'PROXY_SHARED_SECRET: required in production (the API only accepts proxied traffic)',
    ]);
    expect(issuesOf({ ...prod, PROXY_SHARED_SECRET: 'short' })[0]).toMatch(
      /^PROXY_SHARED_SECRET: must be at least 32/,
    );
    expect(issuesOf({ ...prod, MONGO_URI: 'mongodb://db1:27017/resolve?tls=true' })).toEqual([
      'MONGO_URI: credentials required in production',
    ]);
    expect(issuesOf({ ...prod, MONGO_URI: 'mongodb://app:pw@db1:27017/resolve' })).toEqual([
      'MONGO_URI: TLS required in production (tls=true or mongodb+srv)',
    ]);
    expect(
      loadConfig({ ...prod, MONGO_URI: 'mongodb+srv://app:pw@cluster.example.net/resolve' })
        .mongoUri,
    ).toContain('+srv');
    expect(
      loadConfig({
        ...prod,
        MYSQL_SSL_MODE: 'disabled',
        MYSQL_ALLOW_PLAINTEXT: 'true',
        MONGO_URI: 'mongodb://app:pw@mongo:27017/resolve',
        MONGO_ALLOW_PLAINTEXT: 'true',
      }).mysql.ssl,
    ).toEqual({ mode: 'disabled' });
  });

  it('requires auth secrets, an https app URL and a real mail transport in production', () => {
    expect(
      issuesOf({
        ...prod,
        ACCESS_TOKEN_SECRET: undefined,
        CSRF_SECRET: undefined,
        APP_BASE_URL: undefined,
        MAIL_TRANSPORT: undefined,
      }),
    ).toEqual([
      'ACCESS_TOKEN_SECRET: required in production',
      'CSRF_SECRET: required in production',
      'APP_BASE_URL: required in production',
      'MAIL_TRANSPORT: the outbox (dev) transport is not allowed in production; use gmail_api or smtp',
    ]);
    expect(issuesOf({ ...prod, MAIL_TRANSPORT: 'outbox' })).toEqual([
      'MAIL_TRANSPORT: the outbox (dev) transport is not allowed in production; use gmail_api or smtp',
    ]);
    expect(issuesOf({ ...prod, APP_BASE_URL: 'http://app.example.com' })).toEqual([
      'APP_BASE_URL: must be https in production',
    ]);
    expect(issuesOf({ ...prod, CSRF_SECRET: 'a'.repeat(40) })).toEqual([
      'CSRF_SECRET: must differ from ACCESS_TOKEN_SECRET',
    ]);
    expect(issuesOf({ ...prod, ACCESS_TOKEN_SECRET: 'short' })[0]).toMatch(
      /^ACCESS_TOKEN_SECRET: must be at least 32/,
    );
    expect(issuesOf({ ...base, MAIL_TRANSPORT: 'smtp', SMTP_USER: 'u' })).toEqual([
      'SMTP_PASSWORD: SMTP_USER and SMTP_PASSWORD must be set together',
    ]);
    const c = loadConfig(prod);
    expect(c.auth.ephemeralSecrets).toBe(false);
    expect(c.mail).toMatchObject({ transport: 'smtp', host: 'smtp.gmail.com', port: 465 });
  });

  it('rejects SMTP misconfiguration at boot in production (L11) and a reserve >= budget', () => {
    expect(issuesOf({ ...prod, SMTP_USER: undefined, SMTP_PASSWORD: undefined })).toEqual([
      'SMTP_USER: required in production (with SMTP_PASSWORD)',
    ]);
    expect(issuesOf({ ...prod, MAIL_FROM: 'Resolve <no-reply@localhost>' })).toEqual([
      'MAIL_FROM: must be a real sender address in production',
    ]);
    expect(issuesOf({ ...prod, SMTP_PORT: '587' })).toEqual([
      'SMTP_PORT: SMTP_SECURE=true expects port 465',
    ]);
    expect(loadConfig({ ...prod, SMTP_PORT: '587', SMTP_SECURE: 'false' }).mail).toMatchObject({
      port: 587,
      secure: false,
    });
    expect(issuesOf({ ...base, MAIL_DAILY_BUDGET: '10', MAIL_PRIORITY_RESERVE: '10' })).toEqual([
      'MAIL_PRIORITY_RESERVE: must be smaller than MAIL_DAILY_BUDGET',
    ]);
    expect(loadConfig(base).mailLimits).toEqual({
      dailyBudget: 400,
      priorityReserve: 100,
      perClass: { ticket_reply: { perRecipientHour: 20, perRecipientDay: 60 } },
      replyReserve: 150,
      replyPerWorkspaceDay: 100,
    });
  });

  it('accepts AUTH_RATE_LIMIT_SCALE only when NODE_ENV=test', () => {
    expect(
      loadConfig({ ...base, NODE_ENV: 'test', AUTH_RATE_LIMIT_SCALE: '50' }).authRateLimitScale,
    ).toBe(50);
    expect(loadConfig(base).authRateLimitScale).toBe(1);
    expect(issuesOf({ ...base, AUTH_RATE_LIMIT_SCALE: '50' })).toEqual([
      'AUTH_RATE_LIMIT_SCALE: is a test-only switch; allowed only when NODE_ENV=test',
    ]);
    expect(issuesOf({ ...prod, AUTH_RATE_LIMIT_SCALE: '50' })).toEqual([
      'AUTH_RATE_LIMIT_SCALE: is a test-only switch; allowed only when NODE_ENV=test',
    ]);
  });

  it('accepts MAIL_NEW_ACCOUNT_SCALE only when NODE_ENV=test (web team)', () => {
    expect(
      loadConfig({ ...base, NODE_ENV: 'test', MAIL_NEW_ACCOUNT_SCALE: '10' }).mailLimits,
    ).toMatchObject({ newAccountVerifyHour: 300, newAccountVerifyDay: 1_000 });
    expect(loadConfig(base).mailLimits).not.toHaveProperty('newAccountVerifyDay');
    expect(issuesOf({ ...base, MAIL_NEW_ACCOUNT_SCALE: '10' })).toEqual([
      'MAIL_NEW_ACCOUNT_SCALE: is a test-only switch; allowed only when NODE_ENV=test',
    ]);
    expect(issuesOf({ ...prod, MAIL_NEW_ACCOUNT_SCALE: '10' })).toEqual([
      'MAIL_NEW_ACCOUNT_SCALE: is a test-only switch; allowed only when NODE_ENV=test',
    ]);
  });

  it('generates per-process auth secrets outside production', () => {
    const a = loadConfig(base);
    const b = loadConfig(base);
    expect(a.auth.ephemeralSecrets).toBe(true);
    expect(a.auth.accessTokenSecret).not.toBe(b.auth.accessTokenSecret);
    expect(a.auth.csrfSecret.length).toBeGreaterThanOrEqual(32);
    expect(a.mail.transport).toBe('outbox');
  });

  it('never echoes secret values in error messages', () => {
    const secret = 'sup3r-s3cret-pa55';
    try {
      loadConfig({ ...base, MYSQL_PASSWORD: secret, MONGO_URI: `bad://${secret}` });
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
      return;
    }
    throw new Error('expected ConfigError');
  });

  it('validates the Phase 3 mail, IMAP and encryption settings (fail fast in production)', () => {
    expect(issuesOf({ ...prod, ENCRYPTION_KEYS: undefined })).toEqual([
      'ENCRYPTION_KEYS: required in production (kid:<base64 32-byte key>)',
    ]);
    expect(issuesOf({ ...base, ENCRYPTION_KEYS: 'k1:short' })[0]).toMatch(/^ENCRYPTION_KEYS: /);
    expect(issuesOf({ ...prod, IMAP_ENABLED: 'true' })).toEqual([
      'IMAP_PASSWORD: IMAP_USER and IMAP_PASSWORD are required when IMAP_ENABLED=true',
      'INBOUND_ADDRESS: required in production when IMAP_USER is not an email address',
    ]);
    const imap = {
      ...prod,
      IMAP_ENABLED: 'true',
      IMAP_USER: 'inbox@gmail.com',
      IMAP_PASSWORD: 'app',
    };
    expect(issuesOf({ ...imap, IMAP_SECURE: 'false' })).toEqual([
      'IMAP_SECURE: IMAP must use verified TLS in production',
    ]);
    const cfg = loadConfig(imap);
    expect(cfg.ticketing.inboundAddress).toBe('inbox@gmail.com');
    expect(cfg.ticketing.imap).toMatchObject({ host: 'imap.gmail.com', port: 993, secure: true });
    expect(cfg.ticketing.messageIdDomain).toBe('app.example.com');
    expect(issuesOf({ ...prod, MAIL_REPLY_RESERVE: '300' })).toEqual([
      'MAIL_REPLY_RESERVE: MAIL_PRIORITY_RESERVE + MAIL_REPLY_RESERVE must be smaller than MAIL_DAILY_BUDGET',
    ]);
    expect(
      issuesOf({ ...base, SMTP_FALLBACK_HOST: 'smtp-relay.brevo.com', SMTP_FALLBACK_USER: 'u' }),
    ).toEqual([
      'SMTP_FALLBACK_PASSWORD: SMTP_FALLBACK_USER and SMTP_FALLBACK_PASSWORD must be set together',
    ]);
  });

  const gmailProd = {
    ...prod,
    MAIL_TRANSPORT: 'gmail_api',
    SMTP_USER: undefined,
    SMTP_PASSWORD: undefined,
    GMAIL_CLIENT_ID: '1234-abc.apps.googleusercontent.com',
    GMAIL_CLIENT_SECRET: 'GOCSPX-test-secret',
    GMAIL_REFRESH_TOKEN: '1//0g-test-refresh-token',
  };

  it('accepts the Gmail API transport in production without any SMTP settings (ADR-0020)', () => {
    const c = loadConfig(gmailProd);
    expect(c.mail).toEqual({
      transport: 'gmail_api',
      from: 'Resolve <support@example.com>',
      gmail: {
        clientId: '1234-abc.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-test-secret',
        refreshToken: '1//0g-test-refresh-token',
      },
    });
    // SMTP_PORT/SMTP_SECURE mismatches are irrelevant when SMTP is not used.
    expect(() => loadConfig({ ...gmailProd, SMTP_PORT: '587' })).not.toThrow();
    // The optional SMTP relay fallback (Brevo on 2525 works on Render) still applies.
    expect(
      loadConfig({
        ...gmailProd,
        SMTP_FALLBACK_HOST: 'smtp-relay.brevo.com',
        SMTP_FALLBACK_PORT: '2525',
      }).mail,
    ).toMatchObject({ fallback: { host: 'smtp-relay.brevo.com', port: 2525, secure: false } });
  });

  it('requires the three Gmail OAuth variables whenever MAIL_TRANSPORT=gmail_api', () => {
    expect(
      issuesOf({ ...gmailProd, GMAIL_CLIENT_SECRET: undefined, GMAIL_REFRESH_TOKEN: '' }),
    ).toEqual([
      'GMAIL_CLIENT_SECRET: is required when MAIL_TRANSPORT=gmail_api',
      'GMAIL_REFRESH_TOKEN: is required when MAIL_TRANSPORT=gmail_api (the variable is set but empty)',
    ]);
    expect(issuesOf({ ...base, MAIL_TRANSPORT: 'gmail_api' })).toEqual([
      'GMAIL_CLIENT_ID: is required when MAIL_TRANSPORT=gmail_api',
      'GMAIL_CLIENT_SECRET: is required when MAIL_TRANSPORT=gmail_api',
      'GMAIL_REFRESH_TOKEN: is required when MAIL_TRANSPORT=gmail_api',
    ]);
    expect(issuesOf({ ...gmailProd, GMAIL_REFRESH_TOKEN: '1//0g token' })).toEqual([
      'GMAIL_REFRESH_TOKEN: must not contain whitespace',
    ]);
    expect(issuesOf({ ...gmailProd, MAIL_FROM: 'Resolve <no-reply@localhost>' })).toEqual([
      'MAIL_FROM: must be a real sender address in production',
    ]);
    expect(issuesOf({ ...gmailProd, MAIL_TRANSPORT: 'sendgrid' })[0]).toMatch(/^MAIL_TRANSPORT:/);
  });

  it('treats empty optional variables as unset (Render leaves sync: false values empty)', () => {
    const empty = {
      ACCESS_TOKEN_PREVIOUS_SECRET: '',
      SMTP_FALLBACK_HOST: '',
      SMTP_FALLBACK_USER: '',
      SMTP_FALLBACK_PASSWORD: '',
      MAIL_MESSAGE_ID_DOMAIN: '',
      GEMINI_API_KEY: '',
      GROQ_API_KEY: ' ',
      OPERATOR_TOKENS: '',
      ALERT_EMAIL: '',
      INBOUND_ADDRESS: '',
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_API_TOKEN: '',
      DRAIN_DELAY_MS: '',
      SMTP_PORT: '',
      DEMO_TTL_MINUTES: '',
      EMBEDDINGS_TIMEOUT_MS: '',
      AI_DAILY_BUDGET_GROQ: '',
    };
    const c = loadConfig({ ...prod, ...empty });
    expect(c.auth.accessTokenPreviousSecret).toBeUndefined();
    expect(c.mail).toMatchObject({ transport: 'smtp', port: 465 });
    expect(c.mail).not.toHaveProperty('fallback');
    expect(c.ticketing.messageIdDomain).toBe('app.example.com');
    expect(c.operatorTokens).toEqual([]);
    expect(c.alertEmail).toBeUndefined();
    expect(c.ticketing.inboundAddress).toBeNull();
    expect(c.drainDelayMs).toBe(5_000);
    expect(c.kb.embeddings.timeoutMs).toBe(10_000);
    expect(c.ai.providers.groq).toBeNull();
    expect(c.ai.providers.gemini).toBeNull();
    expect(demoLimitsFromEnv(empty)).toEqual(DEFAULT_DEMO_LIMITS);
    // The same variables, set to bad values, are still validated.
    expect(issuesOf({ ...prod, ALERT_EMAIL: 'not-an-email', OPERATOR_TOKENS: 'x' })).toHaveLength(
      2,
    );
  });

  it('trusts mx.google.com when INBOUND_TRUSTED_AUTHSERV_IDS is unset or empty, nobody for none', () => {
    const ids = (v?: string) =>
      loadConfig({ ...base, ...(v === undefined ? {} : { INBOUND_TRUSTED_AUTHSERV_IDS: v }) })
        .ticketing.trustedAuthservIds;
    expect(ids()).toEqual(['mx.google.com']);
    expect(ids('')).toEqual(['mx.google.com']);
    expect(ids('  ')).toEqual(['mx.google.com']);
    expect(ids('none')).toEqual([]);
    expect(ids(' NONE ')).toEqual([]);
    expect(ids('mx.google.com, mx.example.net')).toEqual(['mx.google.com', 'mx.example.net']);
    // `none` only means "nobody" on its own, never as one id among others.
    expect(ids('none,mx.example.net')).toEqual(['none', 'mx.example.net']);
  });

  it('still refuses required variables that are set but empty, and says so', () => {
    expect(issuesOf({ ...prod, MYSQL_HOST: '', MONGO_URI: ' ' })).toEqual([
      'MYSQL_HOST: is required (the variable is set but empty)',
      'MONGO_URI: is required (the variable is set but empty)',
    ]);
    expect(issuesOf({ ...prod, ACCESS_TOKEN_SECRET: '' })).toEqual([
      'ACCESS_TOKEN_SECRET: required in production (the variable is set but empty)',
    ]);
    expect(issuesOf({ ...prod, MYSQL_PASSWORD: '' })).toEqual([
      'MYSQL_PASSWORD: required in production (the variable is set but empty)',
    ]);
  });

  it('refuses a TiDB or MySQL root user in production (RS-M4), and allows it in development', () => {
    const message =
      'MYSQL_USER: must not be a root user in production; use the least-privilege <prefix>.resolve_app user (docs/DEPLOY-SETUP.md section 2)';
    for (const user of ['root', 'ROOT', '4BxxxxxxXXX.root', ' 4Bxx.Root ']) {
      expect(issuesOf({ ...prod, MYSQL_USER: user })).toEqual([message]);
    }
    for (const user of ['4BxxxxxxXXX.resolve_app', 'rooted', 'root.app', 'resolve_root_x']) {
      expect(() => loadConfig({ ...prod, MYSQL_USER: user })).not.toThrow();
    }
    expect(loadConfig({ ...base, MYSQL_USER: 'root' }).mysql.user).toBe('root');
  });
});
