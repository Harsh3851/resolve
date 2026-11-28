import * as z from 'zod';

const port = z.coerce.number().int().min(1).max(65535);
const positiveInt = z.coerce.number().int().positive();

const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  );

const trustProxy = z
  .string()
  .default('false')
  .transform((v, ctx): boolean | number => {
    if (v === 'true') return true;
    if (v === 'false') return false;
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0) return n;
    ctx.addIssue({ code: 'custom', message: 'must be true, false or a hop count' });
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
    CORS_ORIGINS: csv.pipe(z.array(z.url({ protocol: /^https?$/ }))),
    MYSQL_HOST: z.string().min(1),
    MYSQL_PORT: port.default(3306),
    MYSQL_USER: z.string().min(1),
    MYSQL_PASSWORD: z.string().default(''),
    MYSQL_DATABASE: z.string().regex(/^[A-Za-z0-9_]+$/, 'letters, digits and underscore only'),
    MYSQL_POOL_SIZE: positiveInt.max(100).default(10),
    MONGO_URI: z
      .string()
      .regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// URI'),
    RATE_LIMIT_WINDOW_MS: positiveInt.default(60_000),
    RATE_LIMIT_MAX_PER_IP: positiveInt.default(300),
    READINESS_TIMEOUT_MS: positiveInt.default(2_000),
    SHUTDOWN_GRACE_MS: positiveInt.default(10_000),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    if (env.CORS_ORIGINS.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'required in production' });
    }
    if (env.CORS_ORIGINS.some((o) => o.startsWith('http://'))) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message: 'must be https in production',
      });
    }
    if (env.MYSQL_PASSWORD.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['MYSQL_PASSWORD'], message: 'required in production' });
    }
  });

export interface Config {
  env: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  trustProxy: boolean | number;
  corsOrigins: readonly string[];
  mysql: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    poolSize: number;
  };
  mongoUri: string;
  rateLimit: { windowMs: number; maxPerIp: number };
  readinessTimeoutMs: number;
  shutdownGraceMs: number;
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
  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    trustProxy: e.TRUST_PROXY,
    corsOrigins: e.CORS_ORIGINS.map((o) => new URL(o).origin),
    mysql: {
      host: e.MYSQL_HOST,
      port: e.MYSQL_PORT,
      user: e.MYSQL_USER,
      password: e.MYSQL_PASSWORD,
      database: e.MYSQL_DATABASE,
      poolSize: e.MYSQL_POOL_SIZE,
    },
    mongoUri: e.MONGO_URI,
    rateLimit: { windowMs: e.RATE_LIMIT_WINDOW_MS, maxPerIp: e.RATE_LIMIT_MAX_PER_IP },
    readinessTimeoutMs: e.READINESS_TIMEOUT_MS,
    shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
  };
}
