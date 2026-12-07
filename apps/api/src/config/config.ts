import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import * as z from 'zod';
import { parseEncryptionKeys, type EncryptionKey } from '../infra/security/encryption.js';
import { AI_ENV_KEYS, parseAiConfig, type AiConfig } from './ai-config.js';
import { DEMO_ENV_KEYS } from './demo-config.js';
import { emptyKeys, withoutEmptyValues } from './env-file.js';
import { KB_ENV_KEYS, parseKbConfig, type KbConfig } from './kb-config.js';
import { DEFAULT_MAIL_LIMITS } from '../infra/mail/guarded-mailer.js';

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
    /** disabled | required (TLS, no verification) | verify-identity (chain + hostname). */
    MYSQL_SSL_MODE: z
      .enum(['disabled', 'required', 'verify-identity', 'verify-full'])
      .transform((v) => (v === 'verify-full' ? 'verify-identity' : v))
      .optional(),
    /** CA bundle path for verify-identity, or `system` for Node's bundled public roots. */
    MYSQL_SSL_CA: z.string().min(1).optional(),
    /** Explicit opt-out allowing MYSQL_SSL_MODE=disabled in production (private compose network). */
    MYSQL_ALLOW_PLAINTEXT: bool.default(false),
    MONGO_URI: z
      .string()
      .regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// or mongodb+srv:// URI'),
    /** Explicit opt-out allowing a production Mongo URI without TLS (private compose network). */
    MONGO_ALLOW_PLAINTEXT: bool.default(false),
    /**
     * Secret the edge proxy (Cloudflare Pages Function or nginx) sends in X-Resolve-Proxy-Secret.
     * Required in production: the API then accepts only proxied traffic (ADR-0016).
     */
    PROXY_SHARED_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
    RATE_LIMIT_WINDOW_MS: positiveInt.default(60_000),
    /** Coarse pre-auth DoS ceiling per client IP (IPv6 keyed by /56). See ADR-0012. */
    RATE_LIMIT_MAX_PER_IP: positiveInt.default(3_000),
    READINESS_TIMEOUT_MS: positiveInt.default(2_000),
    SHUTDOWN_GRACE_MS: positiveInt.default(10_000),
    /** Time readiness reports `draining` before the listener closes (lets the LB stop routing). */
    DRAIN_DELAY_MS: nonNegativeInt.optional(),
    /** Public URL of the web app; email links point here. https in production. */
    APP_BASE_URL: origin.optional(),
    /** HS256 signing key for access tokens (>= 32 chars). Required in production. */
    ACCESS_TOKEN_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
    /** Previous signing key, still accepted for verification during rotation. */
    ACCESS_TOKEN_PREVIOUS_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
    /** HMAC key binding the CSRF token to the refresh-token family. Required in production. */
    CSRF_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
    /**
     * outbox (dev/test: JSON lines file) | smtp | gmail_api (HTTPS, for hosts that block outbound
     * SMTP such as Render free, ADR-0020). Production rejects outbox.
     */
    MAIL_TRANSPORT: z.enum(['outbox', 'smtp', 'gmail_api']).default('outbox'),
    MAIL_OUTBOX_PATH: z.string().min(1).default('.data/mail-outbox.jsonl'),
    MAIL_FROM: z.string().min(3).max(320).default('Resolve <no-reply@localhost>'),
    SMTP_HOST: z.string().min(1).default('smtp.gmail.com'),
    SMTP_PORT: port.default(465),
    /** true = implicit TLS (465); false = STARTTLS is required (587). */
    SMTP_SECURE: bool.default(true),
    SMTP_USER: z.string().optional(),
    /** Gmail: an app password (2FA account), never the account password. */
    SMTP_PASSWORD: z.string().optional(),
    /** Platform-wide daily send budget, kept below the provider quota (Gmail: ~500/day). */
    MAIL_DAILY_BUDGET: positiveInt.default(400),
    /** Part of the daily budget reserved for verification and password-reset mail. */
    MAIL_PRIORITY_RESERVE: nonNegativeInt.default(100),
    /**
     * Test-only multiplier for the auth route limits and the stream opens per user (E2E suites);
     * refused outside NODE_ENV=test.
     */
    AUTH_RATE_LIMIT_SCALE: z.coerce.number().positive().max(10_000).optional(),
    /** Test-only multiplier of the new-account verification-mail caps (like AUTH_RATE_LIMIT_SCALE). */
    MAIL_NEW_ACCOUNT_SCALE: z.coerce.number().positive().max(10_000).optional(),
    /** Optional fallback SMTP relay (Brevo: smtp-relay.brevo.com:587), used when the primary fails. */
    SMTP_FALLBACK_HOST: z.string().min(1).optional(),
    SMTP_FALLBACK_PORT: port.default(587),
    SMTP_FALLBACK_SECURE: bool.default(false),
    SMTP_FALLBACK_USER: z.string().optional(),
    SMTP_FALLBACK_PASSWORD: z.string().optional(),
    /** Right-hand side of generated Message-IDs; defaults to the APP_BASE_URL host. */
    MAIL_MESSAGE_ID_DOMAIN: z
      .string()
      .regex(/^[a-z0-9.-]+$/i, 'a domain name')
      .optional(),
    /** Per-customer caps for ticket replies (a support thread has many); inside the daily budget. */
    MAIL_REPLY_PER_RECIPIENT_HOUR: positiveInt.max(1_000).default(20),
    MAIL_REPLY_PER_RECIPIENT_DAY: positiveInt.max(10_000).default(60),
    /** Daily budget slice only customer replies may use (invites/notices cannot touch it). */
    MAIL_REPLY_RESERVE: nonNegativeInt.default(150),
    /** Customer replies per workspace per day. */
    MAIL_REPLY_PER_WORKSPACE_DAY: positiveInt.default(100),
    /** Delivery attempts for a ticket reply before it is dead-lettered. */
    MAIL_SEND_MAX_ATTEMPTS: positiveInt.max(30).default(8),
    /** all (HTTP + jobs, default) | http (no job runner) | worker (jobs; HTTP serves probes). */
    ROLE: z.enum(['all', 'http', 'worker']).default('all'),
    /** AES-256-GCM keys for *_enc columns: `kid:base64(32 bytes)[,...]`, first one encrypts. */
    ENCRYPTION_KEYS: z.string().optional(),
    /**
     * Where fatal errors (startup failure, crash) and abuse/budget alerts are emailed, rate
     * limited (Phase 9 alerting; Render's own deploy/crash notifications cover the rest).
     */
    ALERT_EMAIL: z.email().optional(),
    /**
     * Operators allowed on /api/v1/ops/* (outbound-mail kill switch, ADR-0018), as
     * `label:sha256hex[,label:sha256hex...]`: each operator has a named token, and the audit
     * log records the label. Unset: the operator API answers 404.
     */
    OPERATOR_TOKENS: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9_-]{0,31}:[a-f0-9]{64}(,[a-z0-9][a-z0-9_-]{0,31}:[a-f0-9]{64})*$/,
        'label:sha256hex pairs, comma separated (scripts/gen-secrets.mjs)',
      )
      .optional(),
    /** Shared support inbox whose plus-addresses route mail to channels (defaults to IMAP_USER). */
    INBOUND_ADDRESS: z.email().optional(),
    /**
     * Receiving MTA ids whose Authentication-Results we trust for sender verification (M1).
     * Unset or empty means the default `mx.google.com` (empty variables count as unset); `none`
     * trusts no header, so every IMAP sender is unverified.
     */
    INBOUND_TRUSTED_AUTHSERV_IDS: csv
      .default(['mx.google.com'])
      .transform((ids) => (ids.length === 1 && ids[0]?.toLowerCase() === 'none' ? [] : ids)),
    /** Poll the shared inbox over IMAP (production adapter on the free plan, ADR-0016). */
    IMAP_ENABLED: bool.default(false),
    IMAP_HOST: z.string().min(1).default('imap.gmail.com'),
    IMAP_PORT: port.default(993),
    IMAP_SECURE: bool.default(true),
    IMAP_USER: z.string().optional(),
    /** Gmail: an app password (2FA account). Never logged. */
    IMAP_PASSWORD: z.string().optional(),
    IMAP_MAILBOX: z.string().min(1).default('INBOX'),
    IMAP_POLL_INTERVAL_MS: positiveInt.min(5_000).default(60_000),
    IMAP_TLS_REJECT_UNAUTHORIZED: bool.default(true),
    /** SSE (ADR-0008): heartbeat comment interval and connection caps. */
    SSE_HEARTBEAT_MS: positiveInt.default(25_000),
    SSE_MAX_PER_USER: positiveInt.default(5),
    SSE_MAX_PER_WORKSPACE: positiveInt.default(500),
    SSE_MAX_PER_INSTANCE: positiveInt.default(2_000),
    /**
     * Platform storage governance (release security RS-H2): per-workspace byte quotas by tier
     * and the platform guard over the Mongo database size (Atlas M0: 512 MB).
     */
    STORAGE_QUOTA_VERIFIED_MB: positiveInt.max(100_000).default(25),
    STORAGE_QUOTA_UNVERIFIED_MB: positiveInt.max(100_000).default(2),
    STORAGE_QUOTA_DEMO_MB: positiveInt.max(100_000).default(2),
    /** Aggregate cap of one owner account across all the workspaces it owns (P1-3). */
    STORAGE_QUOTA_OWNER_MB: positiveInt.max(100_000).default(50),
    STORAGE_PLATFORM_LIMIT_MB: positiveInt.max(10_000_000).default(512),
    STORAGE_ADMISSION_PERCENT: positiveInt.max(100).default(80),
    STORAGE_READ_ONLY_PERCENT: positiveInt.max(100).default(95),
    STORAGE_CHECK_INTERVAL_MS: positiveInt.min(10_000).default(300_000),
    /**
     * Attachment content (ADR-0022, H1): the share of a workspace's quota its files may hold, and
     * the share files may never use (kept for messages and tickets), in percent.
     */
    STORAGE_ATTACHMENT_PERCENT: positiveInt.max(100).default(20),
    STORAGE_CORE_RESERVE_PERCENT: nonNegativeInt.max(50).default(10),
    /**
     * Daily request quota of the Pages Functions proxy (free plan: 100 000, RS-M5). The API counts
     * proxied requests and alerts ALERT_EMAIL at 70 % and 90 % of it.
     */
    PAGES_FUNCTIONS_DAILY_LIMIT: positiveInt.max(1_000_000_000).default(100_000),
    /**
     * Least-privilege database users (release security RS-M4): the API connects as MYSQL_USER
     * (DML only); `npm run db:migrate` connects as MIGRATION_MYSQL_USER (DDL) when it is set.
     */
    MIGRATION_MYSQL_USER: z.string().min(1).optional(),
    MIGRATION_MYSQL_PASSWORD: z.string().optional(),
    /**
     * Gmail API transport (MAIL_TRANSPORT=gmail_api, ADR-0020): an OAuth client of the support
     * mailbox's Google Cloud project and a refresh token with the gmail.send scope only
     * (scripts/gmail-refresh-token.mjs, docs/DEPLOY-SETUP.md section 5).
     */
    GMAIL_CLIENT_ID: z.string().regex(/^\S+$/, 'must not contain whitespace').optional(),
    GMAIL_CLIENT_SECRET: z.string().regex(/^\S+$/, 'must not contain whitespace').optional(),
    GMAIL_REFRESH_TOKEN: z.string().regex(/^\S+$/, 'must not contain whitespace').optional(),
  })
  .superRefine((env, ctx) => {
    if (env.MAIL_TRANSPORT === 'smtp' && Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_PASSWORD'],
        message: 'SMTP_USER and SMTP_PASSWORD must be set together',
      });
    }
    if (env.MAIL_TRANSPORT === 'gmail_api') {
      for (const key of [
        'GMAIL_CLIENT_ID',
        'GMAIL_CLIENT_SECRET',
        'GMAIL_REFRESH_TOKEN',
      ] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'is required when MAIL_TRANSPORT=gmail_api',
          });
        }
      }
    }
    if (Boolean(env.SMTP_FALLBACK_USER) !== Boolean(env.SMTP_FALLBACK_PASSWORD)) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_FALLBACK_PASSWORD'],
        message: 'SMTP_FALLBACK_USER and SMTP_FALLBACK_PASSWORD must be set together',
      });
    }
    if (env.IMAP_ENABLED && (!env.IMAP_USER || !env.IMAP_PASSWORD)) {
      ctx.addIssue({
        code: 'custom',
        path: ['IMAP_PASSWORD'],
        message: 'IMAP_USER and IMAP_PASSWORD are required when IMAP_ENABLED=true',
      });
    }
    try {
      parseEncryptionKeys(env.ENCRYPTION_KEYS);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENCRYPTION_KEYS'],
        message: err instanceof Error ? err.message : 'invalid',
      });
    }
    if (env.MAIL_NEW_ACCOUNT_SCALE !== undefined && env.NODE_ENV !== 'test') {
      ctx.addIssue({
        code: 'custom',
        path: ['MAIL_NEW_ACCOUNT_SCALE'],
        message: 'is a test-only switch; allowed only when NODE_ENV=test',
      });
    }
    if (env.AUTH_RATE_LIMIT_SCALE !== undefined && env.NODE_ENV !== 'test') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_RATE_LIMIT_SCALE'],
        message: 'is a test-only switch; allowed only when NODE_ENV=test',
      });
    }
    if (
      env.MAIL_PRIORITY_RESERVE < env.MAIL_DAILY_BUDGET &&
      env.MAIL_PRIORITY_RESERVE + env.MAIL_REPLY_RESERVE >= env.MAIL_DAILY_BUDGET
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['MAIL_REPLY_RESERVE'],
        message:
          'MAIL_PRIORITY_RESERVE + MAIL_REPLY_RESERVE must be smaller than MAIL_DAILY_BUDGET',
      });
    }
    if (env.MAIL_PRIORITY_RESERVE >= env.MAIL_DAILY_BUDGET) {
      ctx.addIssue({
        code: 'custom',
        path: ['MAIL_PRIORITY_RESERVE'],
        message: 'must be smaller than MAIL_DAILY_BUDGET',
      });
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
    if (!env.ACCESS_TOKEN_SECRET) issue('ACCESS_TOKEN_SECRET', 'required in production');
    if (!env.CSRF_SECRET) issue('CSRF_SECRET', 'required in production');
    if (env.CSRF_SECRET && env.CSRF_SECRET === env.ACCESS_TOKEN_SECRET) {
      issue('CSRF_SECRET', 'must differ from ACCESS_TOKEN_SECRET');
    }
    if (!env.APP_BASE_URL) issue('APP_BASE_URL', 'required in production');
    if (env.APP_BASE_URL && !env.CORS_ALLOW_HTTP && !env.APP_BASE_URL.startsWith('https://')) {
      issue('APP_BASE_URL', 'must be https in production');
    }
    if (env.MAIL_TRANSPORT === 'outbox') {
      issue(
        'MAIL_TRANSPORT',
        'the outbox (dev) transport is not allowed in production; use gmail_api or smtp',
      );
    } else {
      // Fail at boot, not on the first invite (review L11).
      if (/@localhost\b|@[^@>]*\.local\b/i.test(env.MAIL_FROM) || !env.MAIL_FROM.includes('@')) {
        issue('MAIL_FROM', 'must be a real sender address in production');
      }
    }
    // gmail_api needs no SMTP settings (its OAuth variables are checked above for every env).
    // smtp stays allowed in production (self-hosting), but Render free blocks ports 25/465/587.
    if (env.MAIL_TRANSPORT === 'smtp') {
      if (!env.SMTP_USER) issue('SMTP_USER', 'required in production (with SMTP_PASSWORD)');
      const tlsPort = env.SMTP_SECURE ? 465 : 587;
      if (env.SMTP_PORT !== tlsPort) {
        issue(
          'SMTP_PORT',
          `SMTP_SECURE=${String(env.SMTP_SECURE)} expects port ${String(tlsPort)}`,
        );
      }
    }
    if (env.IMAP_ENABLED && (!env.IMAP_SECURE || !env.IMAP_TLS_REJECT_UNAUTHORIZED)) {
      issue('IMAP_SECURE', 'IMAP must use verified TLS in production');
    }
    if (env.IMAP_ENABLED && !env.INBOUND_ADDRESS && !env.IMAP_USER?.includes('@')) {
      issue('INBOUND_ADDRESS', 'required in production when IMAP_USER is not an email address');
    }
    if (!env.ENCRYPTION_KEYS) {
      issue('ENCRYPTION_KEYS', 'required in production (kid:<base64 32-byte key>)');
    }
    if (env.MYSQL_PASSWORD.length === 0) issue('MYSQL_PASSWORD', 'required in production');
    // The API runs as the least-privilege DML user (RS-M4); root stays in the TiDB SQL editor.
    if (/^root$|\.root$/i.test(env.MYSQL_USER.trim())) {
      issue(
        'MYSQL_USER',
        'must not be a root user in production; use the least-privilege <prefix>.resolve_app user (docs/DEPLOY-SETUP.md section 2)',
      );
    }
    if (env.STORAGE_ATTACHMENT_PERCENT + env.STORAGE_CORE_RESERVE_PERCENT > 100) {
      issue('STORAGE_ATTACHMENT_PERCENT', 'plus STORAGE_CORE_RESERVE_PERCENT must be at most 100');
    }
    if (env.STORAGE_ADMISSION_PERCENT >= env.STORAGE_READ_ONLY_PERCENT) {
      issue('STORAGE_ADMISSION_PERCENT', 'must be below STORAGE_READ_ONLY_PERCENT');
    }
    if (!env.PROXY_SHARED_SECRET) {
      issue('PROXY_SHARED_SECRET', 'required in production (the API only accepts proxied traffic)');
    }
    if (env.MYSQL_SSL_MODE === 'disabled') {
      if (!env.MYSQL_ALLOW_PLAINTEXT) {
        issue(
          'MYSQL_SSL_MODE',
          'disabled requires the explicit MYSQL_ALLOW_PLAINTEXT=true opt-out',
        );
      }
    } else if (env.MYSQL_SSL_MODE !== 'verify-identity') {
      issue('MYSQL_SSL_MODE', 'must be verify-identity in production (certificate + hostname)');
    } else if (!env.MYSQL_SSL_CA) {
      issue('MYSQL_SSL_CA', 'required in production (CA bundle path or "system")');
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
    /** verify-identity checks the chain and the hostname; `ca: 'system'` uses Node's roots. */
    ssl: { mode: 'disabled' } | { mode: 'required' } | { mode: 'verify-identity'; ca: string };
  };
  mongoUri: string;
  rateLimit: { windowMs: number; maxPerIp: number };
  readinessTimeoutMs: number;
  shutdownGraceMs: number;
  drainDelayMs: number;
  /** Edge-proxy shared secret; when set, only proxied requests are served (ADR-0016). */
  proxySecret: string | undefined;
  /** SHA-256 (hex) of the operator token (outbound-mail kill switch); undefined disables it. */
  /** Operators of /api/v1/ops (label + SHA-256 of their token); empty disables the API. */
  operatorTokens: readonly { label: string; sha256: string }[];
  /** Recipient of fatal-error alerts; undefined disables them. */
  alertEmail: string | undefined;
  appBaseUrl: string;
  auth: {
    /** Signing secret for access tokens; generated per process outside production. */
    accessTokenSecret: string;
    accessTokenPreviousSecret?: string;
    csrfSecret: string;
    /** True when the secrets above were generated (sessions do not survive a restart). */
    ephemeralSecrets: boolean;
  };
  mailLimits: {
    dailyBudget: number;
    priorityReserve: number;
    /** Per-recipient caps per mail class (ticket replies, Phase 3). */
    perClass: Readonly<Record<string, { perRecipientHour: number; perRecipientDay: number }>>;
    replyReserve: number;
    replyPerWorkspaceDay: number;
    /** Only with the test-only MAIL_NEW_ACCOUNT_SCALE: scaled new-account verification caps. */
    newAccountVerifyHour?: number;
    newAccountVerifyDay?: number;
  };
  /** Multiplier for the auth route limits (1 outside tests). */
  authRateLimitScale: number;
  mail:
    | { transport: 'outbox'; from: string; outboxPath: string }
    | {
        /** Gmail API over HTTPS (ADR-0020): Render free blocks outbound SMTP. */
        transport: 'gmail_api';
        from: string;
        gmail: { clientId: string; clientSecret: string; refreshToken: string };
        /** Optional SMTP relay tried when the Gmail API rejects a message (see DEPLOY.md). */
        fallback?: MailFallback;
      }
    | {
        transport: 'smtp';
        from: string;
        host: string;
        port: number;
        secure: boolean;
        user?: string;
        password?: string;
        /** Fallback relay (Brevo) tried when the primary rejects a message. */
        fallback?: MailFallback;
      };
  /** all | http | worker (ARCHITECTURE 1, runtime units). */
  role: 'all' | 'http' | 'worker';
  encryptionKeys: readonly EncryptionKey[];
  ticketing: TicketingConfig;
  /** Knowledge base and embeddings (Phase 4, see kb-config.ts). */
  kb: KbConfig;
  /** AI providers and platform budgets (Phase 5, see ai-config.ts). */
  ai: AiConfig;
  /** Storage governance (release security RS-H2), bytes. */
  storage: {
    tiers: { verified: number; unverified: number; demo: number };
    /** Aggregate allowance of one owner account across its workspaces. */
    ownerBytes: number;
    platformBytes: number;
    admissionRatio: number;
    readOnlyRatio: number;
    checkIntervalMs: number;
    /** Attachment content: share of the tier files may hold, share they may never use. */
    attachments: { share: number; coreReserve: number };
  };
  /** Daily request quota of the edge proxy (Pages Functions), for the usage alert. */
  pagesFunctionsDailyLimit: number;
  /** Credentials `npm run db:migrate` uses instead of `mysql.user` (RS-M4); undefined: same user. */
  migrationMysql: { user: string; password: string } | undefined;
}

/** SMTP relay used when the primary transport rejects a message (SMTP_FALLBACK_*). */
export interface MailFallback {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
}

/** Phase 3 settings (tickets, inbound/outbound mail, realtime). */
export interface TicketingConfig {
  messageIdDomain: string;
  mailMaxAttempts: number;
  /** Shared inbox base address for plus-addressing; null when no inbox is configured. */
  inboundAddress: string | null;
  /** authserv-ids whose Authentication-Results headers are trusted (the IMAP inbox's MTA). */
  trustedAuthservIds: readonly string[];
  imap:
    | {
        host: string;
        port: number;
        secure: boolean;
        user: string;
        password: string;
        mailbox: string;
        rejectUnauthorized: boolean;
        pollIntervalMs: number;
      }
    | undefined;
  sse: { heartbeatMs: number; maxPerUser: number; maxPerWorkspace: number; maxPerInstance: number };
}

export class ConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/** Parses and validates configuration. Throws ConfigError listing every problem (never values). */
/** Every environment variable the API reads (config completeness test, Phase 9). */
export const ENV_KEYS: readonly string[] = [
  ...new Set([...Object.keys(envSchema.shape), ...AI_ENV_KEYS, ...KB_ENV_KEYS, ...DEMO_ENV_KEYS]),
];

export function loadConfig(rawSource: NodeJS.ProcessEnv): Config {
  // Empty variables count as unset (env-file.ts), in every parser.
  const source = withoutEmptyValues(rawSource);
  const empty = emptyKeys(rawSource);
  const result = envSchema.safeParse(source);
  const kb = parseKbConfig(source);
  const ai = parseAiConfig(source);
  if (!result.success || !kb.ok || !ai.ok) {
    const describe = (path: PropertyKey[], message: string) => {
      const key = String(path[0] ?? '');
      if (!empty.has(key)) return `${path.map(String).join('.') || '(root)'}: ${message}`;
      const text = message.includes('received undefined') ? 'is required' : message;
      return `${path.map(String).join('.')}: ${text} (the variable is set but empty)`;
    };
    throw new ConfigError([
      ...(result.error?.issues.map((i) => describe(i.path, i.message)) ?? []),
      ...(kb.ok ? [] : kb.issues),
      ...(ai.ok ? [] : ai.issues),
    ]);
  }
  const e = result.data;
  const sslMode = e.MYSQL_SSL_MODE ?? 'disabled';
  const fallback: MailFallback | undefined = e.SMTP_FALLBACK_HOST
    ? {
        host: e.SMTP_FALLBACK_HOST,
        port: e.SMTP_FALLBACK_PORT,
        secure: e.SMTP_FALLBACK_SECURE,
        ...(e.SMTP_FALLBACK_USER ? { user: e.SMTP_FALLBACK_USER } : {}),
        ...(e.SMTP_FALLBACK_PASSWORD ? { password: e.SMTP_FALLBACK_PASSWORD } : {}),
      }
    : undefined;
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
        sslMode === 'verify-identity'
          ? { mode: 'verify-identity', ca: e.MYSQL_SSL_CA ?? 'system' }
          : { mode: sslMode },
    },
    mongoUri: e.MONGO_URI,
    rateLimit: { windowMs: e.RATE_LIMIT_WINDOW_MS, maxPerIp: e.RATE_LIMIT_MAX_PER_IP },
    readinessTimeoutMs: e.READINESS_TIMEOUT_MS,
    shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
    drainDelayMs: e.DRAIN_DELAY_MS ?? (e.NODE_ENV === 'production' ? 5_000 : 0),
    proxySecret: e.PROXY_SHARED_SECRET,
    operatorTokens: (e.OPERATOR_TOKENS ?? '')
      .split(',')
      .filter(Boolean)
      .map((pair) => {
        const [label = '', sha256 = ''] = pair.split(':');
        return { label, sha256 };
      }),
    alertEmail: e.ALERT_EMAIL,
    appBaseUrl: e.APP_BASE_URL ?? e.CORS_ORIGINS[0] ?? 'http://localhost:4200',
    auth: {
      // Outside production a missing secret is generated per process (never a hardcoded value).
      accessTokenSecret: e.ACCESS_TOKEN_SECRET ?? randomBytes(32).toString('base64url'),
      ...(e.ACCESS_TOKEN_PREVIOUS_SECRET
        ? { accessTokenPreviousSecret: e.ACCESS_TOKEN_PREVIOUS_SECRET }
        : {}),
      csrfSecret: e.CSRF_SECRET ?? randomBytes(32).toString('base64url'),
      ephemeralSecrets: !e.ACCESS_TOKEN_SECRET || !e.CSRF_SECRET,
    },
    mailLimits: {
      dailyBudget: e.MAIL_DAILY_BUDGET,
      priorityReserve: e.MAIL_PRIORITY_RESERVE,
      perClass: {
        ticket_reply: {
          perRecipientHour: e.MAIL_REPLY_PER_RECIPIENT_HOUR,
          perRecipientDay: e.MAIL_REPLY_PER_RECIPIENT_DAY,
        },
      },
      replyReserve: e.MAIL_REPLY_RESERVE,
      replyPerWorkspaceDay: e.MAIL_REPLY_PER_WORKSPACE_DAY,
      // Test-only (refused outside NODE_ENV=test above): e2e suites sign up many accounts.
      ...(e.MAIL_NEW_ACCOUNT_SCALE !== undefined
        ? {
            newAccountVerifyHour: Math.ceil(
              (DEFAULT_MAIL_LIMITS.newAccountVerifyHour ?? 30) * e.MAIL_NEW_ACCOUNT_SCALE,
            ),
            newAccountVerifyDay: Math.ceil(
              (DEFAULT_MAIL_LIMITS.newAccountVerifyDay ?? 100) * e.MAIL_NEW_ACCOUNT_SCALE,
            ),
          }
        : {}),
    },
    authRateLimitScale: e.AUTH_RATE_LIMIT_SCALE ?? 1,
    mail:
      e.MAIL_TRANSPORT === 'outbox'
        ? { transport: 'outbox', from: e.MAIL_FROM, outboxPath: e.MAIL_OUTBOX_PATH }
        : e.MAIL_TRANSPORT === 'gmail_api'
          ? {
              transport: 'gmail_api',
              from: e.MAIL_FROM,
              // Presence is enforced by the schema above whenever MAIL_TRANSPORT=gmail_api.
              gmail: {
                clientId: e.GMAIL_CLIENT_ID ?? '',
                clientSecret: e.GMAIL_CLIENT_SECRET ?? '',
                refreshToken: e.GMAIL_REFRESH_TOKEN ?? '',
              },
              ...(fallback ? { fallback } : {}),
            }
          : {
              transport: 'smtp',
              from: e.MAIL_FROM,
              host: e.SMTP_HOST,
              port: e.SMTP_PORT,
              secure: e.SMTP_SECURE,
              ...(e.SMTP_USER ? { user: e.SMTP_USER } : {}),
              ...(e.SMTP_PASSWORD ? { password: e.SMTP_PASSWORD } : {}),
              ...(fallback ? { fallback } : {}),
            },
    role: e.ROLE,
    encryptionKeys: parseEncryptionKeys(e.ENCRYPTION_KEYS),
    ticketing: {
      messageIdDomain:
        e.MAIL_MESSAGE_ID_DOMAIN ??
        new URL(e.APP_BASE_URL ?? e.CORS_ORIGINS[0] ?? 'http://localhost').hostname,
      mailMaxAttempts: e.MAIL_SEND_MAX_ATTEMPTS,
      inboundAddress:
        e.INBOUND_ADDRESS ?? (e.IMAP_ENABLED && e.IMAP_USER?.includes('@') ? e.IMAP_USER : null),
      trustedAuthservIds: e.INBOUND_TRUSTED_AUTHSERV_IDS,
      imap:
        e.IMAP_ENABLED && e.IMAP_USER && e.IMAP_PASSWORD
          ? {
              host: e.IMAP_HOST,
              port: e.IMAP_PORT,
              secure: e.IMAP_SECURE,
              user: e.IMAP_USER,
              password: e.IMAP_PASSWORD,
              mailbox: e.IMAP_MAILBOX,
              rejectUnauthorized: e.IMAP_TLS_REJECT_UNAUTHORIZED,
              pollIntervalMs: e.IMAP_POLL_INTERVAL_MS,
            }
          : undefined,
      sse: {
        heartbeatMs: e.SSE_HEARTBEAT_MS,
        maxPerUser: e.SSE_MAX_PER_USER,
        maxPerWorkspace: e.SSE_MAX_PER_WORKSPACE,
        maxPerInstance: e.SSE_MAX_PER_INSTANCE,
      },
    },
    kb: kb.config,
    ai: ai.config,
    storage: {
      tiers: {
        verified: e.STORAGE_QUOTA_VERIFIED_MB * MIB,
        unverified: e.STORAGE_QUOTA_UNVERIFIED_MB * MIB,
        demo: e.STORAGE_QUOTA_DEMO_MB * MIB,
      },
      ownerBytes: e.STORAGE_QUOTA_OWNER_MB * MIB,
      platformBytes: e.STORAGE_PLATFORM_LIMIT_MB * MIB,
      admissionRatio: e.STORAGE_ADMISSION_PERCENT / 100,
      readOnlyRatio: e.STORAGE_READ_ONLY_PERCENT / 100,
      checkIntervalMs: e.STORAGE_CHECK_INTERVAL_MS,
      attachments: {
        share: e.STORAGE_ATTACHMENT_PERCENT / 100,
        coreReserve: e.STORAGE_CORE_RESERVE_PERCENT / 100,
      },
    },
    pagesFunctionsDailyLimit: e.PAGES_FUNCTIONS_DAILY_LIMIT,
    migrationMysql: e.MIGRATION_MYSQL_USER
      ? { user: e.MIGRATION_MYSQL_USER, password: e.MIGRATION_MYSQL_PASSWORD ?? '' }
      : undefined,
  };
}

const MIB = 1024 * 1024;
