import { isIP } from 'node:net';
import * as z from 'zod';

const port = z.coerce.number().int().min(1).max(65535);
const positiveInt = z.coerce.number().int().positive();
const nonNegativeInt = z.coerce.number().int().min(0);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  );

/**
 * A browser origin: scheme + host (+ port) only. Validation runs on the parsed URL, so
 * `HTTP://x` is seen as http. Paths, queries, fragments and credentials are rejected because
 * Origin headers never carry them and a typo there silently disables the allowlist entry.
 */
const origin = z.string().transform((raw, ctx) => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be an absolute URL' });
    return z.NEVER;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    ctx.addIssue({ code: 'custom', message: 'must use http or https' });
    return z.NEVER;
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    ctx.addIssue({ code: 'custom', message: 'must be an origin (scheme://host[:port]) only' });
    return z.NEVER;
  }
  return url.origin;
});

const PROXY_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isIpOrCidr(value: string): boolean {
  const [ip, bits, ...rest] = value.split('/');
  if (rest.length > 0 || !ip) return false;
  const family = isIP(ip);
  if (family === 0) return false;
  if (bits === undefined) return true;
  const n = Number(bits);
  return Number.isInteger(n) && n >= 0 && n <= (family === 4 ? 32 : 128);
}

/** Express `trust proxy`: false, true (non-production only), a hop count, or IP/CIDR/keyword list. */
const trustProxy = z
  .string()
  .default('false')
  .transform((v, ctx): boolean | number | string[] => {
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^\d+$/.test(v)) return Number(v);
    const list = v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length > 0 && list.every((s) => PROXY_KEYWORDS.has(s) || isIpOrCidr(s))) return list;
    ctx.addIssue({
      code: 'custom',
      message:
        'must be false, a hop count, or a list of IPs/CIDRs (loopback, linklocal, uniquelocal)',
    });
    return z.NEVER;
  });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().min(1).default('127.0.0.1'),
    PORT: port.default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    TRUST_PROXY: trustProxy,
    CORS_ORIGINS: csv.pipe(z.array(origin)),
    /** Explicit opt-out for http origins in production (local compose on a private network only). */
    CORS_ALLOW_HTTP: bool.default(false),
    MYSQL_HOST: z.string().min(1),
    MYSQL_PORT: port.default(3306),
    MYSQL_USER: z.string().min(1),
    MYSQL_PASSWORD: z.string().default(''),
    MYSQL_DATABASE: z.string().regex(/^[A-Za-z0-9_]+$/, 'letters, digits and underscore only'),
    MYSQL_POOL_SIZE: positiveInt.max(100).default(10),
    MYSQL_SSL_MODE: z.enum(['disabled', 'required', 'verify-full']).optional(),
    MYSQL_SSL_CA: z.string().min(1).optional(),
    MONGO_URI: z
      .string()
      .regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// URI'),
    /** Explicit opt-out allowing a production Mongo URI without TLS (private compose network). */
    MONGO_ALLOW_PLAINTEXT: bool.default(false),
    RATE_LIMIT_WINDOW_MS: positiveInt.default(60_000),
    /** Coarse pre-auth DoS ceiling per client IP (IPv6 keyed by /56). See ADR-0012. */
    RATE_LIMIT_MAX_PER_IP: positiveInt.default(3_000),
    READINESS_TIMEOUT_MS: positiveInt.default(2_000),
    SHUTDOWN_GRACE_MS: positiveInt.default(10_000),
    /** Time readiness reports `draining` before the listener closes (lets the LB stop routing). */
    DRAIN_DELAY_MS: nonNegativeInt.optional(),
  })
  .superRefine((env, ctx) => {
    if (env.MYSQL_SSL_MODE === 'verify-full' && !env.MYSQL_SSL_CA) {
      ctx.addIssue({ code: 'custom', path: ['MYSQL_SSL_CA'], message: 'required for verify-full' });
    }
    if (env.NODE_ENV !== 'production') return;
    const issue = (path: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (env.CORS_ORIGINS.length === 0) issue('CORS_ORIGINS', 'required in production');
    if (!env.CORS_ALLOW_HTTP && env.CORS_ORIGINS.some((o) => !o.startsWith('https://'))) {
      issue('CORS_ORIGINS', 'must be https in production');
    }
    if (env.TRUST_PROXY === true) {
      issue(
        'TRUST_PROXY',
        '"true" trusts any X-Forwarded-For; use a hop count or proxy IP/CIDR list',
      );
    }
    if (env.MYSQL_PASSWORD.length === 0) issue('MYSQL_PASSWORD', 'required in production');
    if (env.MYSQL_SSL_MODE === undefined) {
      issue(
        'MYSQL_SSL_MODE',
        'required in production (verify-full, required, or explicit disabled)',
      );
    }
    let mongo: URL | undefined;
    try {
      mongo = new URL(env.MONGO_URI);
    } catch {
      issue('MONGO_URI', 'must be a valid URI');
    }
    if (mongo) {
      const params = mongo.searchParams;
      const x509 = params.get('authMechanism') === 'MONGODB-X509';
      if (!mongo.username && !x509) issue('MONGO_URI', 'credentials required in production');
      const tls =
        mongo.protocol === 'mongodb+srv:'
          ? params.get('tls') !== 'false' && params.get('ssl') !== 'false'
          : params.get('tls') === 'true' || params.get('ssl') === 'true';
      if (!tls && !env.MONGO_ALLOW_PLAINTEXT) {
        issue('MONGO_URI', 'TLS required in production (tls=true or mongodb+srv)');
      }
    }
  });

export interface Config {
  env: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  trustProxy: boolean | number | string[];
  corsOrigins: readonly string[];
  mysql: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    poolSize: number;
    ssl: { mode: 'disabled' } | { mode: 'required' } | { mode: 'verify-full'; caPath: string };
  };
  mongoUri: string;
  rateLimit: { windowMs: number; maxPerIp: number };
  readinessTimeoutMs: number;
  shutdownGraceMs: number;
  drainDelayMs: number;
}

export class ConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/** Parses and validates configuration. Throws ConfigError listing every problem (never values). */
export function loadConfig(source: NodeJS.ProcessEnv): Config {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  const e = result.data;
  const sslMode = e.MYSQL_SSL_MODE ?? 'disabled';
  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    trustProxy: e.TRUST_PROXY,
    corsOrigins: e.CORS_ORIGINS,
    mysql: {
      host: e.MYSQL_HOST,
      port: e.MYSQL_PORT,
      user: e.MYSQL_USER,
      password: e.MYSQL_PASSWORD,
      database: e.MYSQL_DATABASE,
      poolSize: e.MYSQL_POOL_SIZE,
      ssl:
        sslMode === 'verify-full'
          ? { mode: 'verify-full', caPath: e.MYSQL_SSL_CA ?? '' }
          : { mode: sslMode },
    },
    mongoUri: e.MONGO_URI,
    rateLimit: { windowMs: e.RATE_LIMIT_WINDOW_MS, maxPerIp: e.RATE_LIMIT_MAX_PER_IP },
    readinessTimeoutMs: e.READINESS_TIMEOUT_MS,
    shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
    drainDelayMs: e.DRAIN_DELAY_MS ?? (e.NODE_ENV === 'production' ? 5_000 : 0),
  };
}
