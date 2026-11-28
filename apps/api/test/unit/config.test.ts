import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/config.js';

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
    const issues = issuesOf({ ...prod, CORS_ORIGINS: '', MYSQL_PASSWORD: '' });
    expect(issues).toEqual(
      expect.arrayContaining([
        'CORS_ORIGINS: required in production',
        'MYSQL_PASSWORD: required in production',
      ]),
    );
  });

  const prod = {
    ...base,
    NODE_ENV: 'production',
    MYSQL_PASSWORD: 'x',
    MYSQL_SSL_MODE: 'required',
    MONGO_URI: 'mongodb://app:pw@db1:27017/resolve?replicaSet=rs0&tls=true',
    CORS_ORIGINS: 'https://app.example.com',
    TRUST_PROXY: '1',
  };

  it('accepts a hardened production configuration', () => {
    const c = loadConfig(prod);
    expect(c.drainDelayMs).toBe(5_000);
    expect(c.mysql.ssl).toEqual({ mode: 'required' });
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
      'MYSQL_SSL_MODE: required in production (verify-full, required, or explicit disabled)',
    ]);
    expect(issuesOf({ ...prod, MYSQL_SSL_MODE: 'verify-full' })).toEqual([
      'MYSQL_SSL_CA: required for verify-full',
    ]);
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
        MONGO_URI: 'mongodb://app:pw@mongo:27017/resolve',
        MONGO_ALLOW_PLAINTEXT: 'true',
      }).mysql.ssl,
    ).toEqual({ mode: 'disabled' });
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
});
