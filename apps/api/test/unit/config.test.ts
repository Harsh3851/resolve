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
      mysql: { port: 3306, password: '', poolSize: 10 },
      rateLimit: { windowMs: 60_000, maxPerIp: 300 },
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
    const issues = issuesOf({ ...base, NODE_ENV: 'production' });
    expect(issues).toEqual(
      expect.arrayContaining([
        'CORS_ORIGINS: required in production',
        'MYSQL_PASSWORD: required in production',
      ]),
    );
  });

  it('rejects plain-http CORS origins in production', () => {
    const issues = issuesOf({
      ...base,
      NODE_ENV: 'production',
      MYSQL_PASSWORD: 'x',
      CORS_ORIGINS: 'http://app.example.com',
    });
    expect(issues).toEqual(['CORS_ORIGINS: must be https in production']);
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
