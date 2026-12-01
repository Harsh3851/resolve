import { DEMO_TTL_MINUTES } from '@resolve/shared';
import * as z from 'zod';

/*
 * Demo limits (ARCHITECTURE 15 memory/storage budget). Sizing for the free hosting plan
 * (docs/SCHEDULE.md): one Render instance (512 MB, 0.1 CPU), Atlas M0 (512 MB storage), Groq's
 * free tier.
 *
 * - A seeded demo is about 250 KB in Mongo (25 tickets, ~70 messages, 10 articles with ~25
 *   384-dim vectors, 30 analytics days) plus at most `writesPerDemo` changes of a few KB each:
 *   under 2 MB per demo even when a visitor uses every write, so 20 concurrent demos stay under
 *   40 MB (8 % of M0) and their vector matrices under 1 MB of the 64 MB cache.
 * - CPU is the scarce resource on Render free: 20 concurrent visitors is what one instance can
 *   serve next to real tenants without the p95 budgets slipping.
 * - AI: Groq's platform budget is 900 calls a day (AI_DAILY_BUDGET_GROQ); demos may use at most
 *   90 of them (10 %), 8 per demo, so real tenants keep 90 % whatever the demo traffic.
 */
export interface DemoLimits {
  enabled: boolean;
  ttlMs: number;
  /** Demo workspaces alive at the same time (slots). */
  maxConcurrent: number;
  /** New demos per UTC day, platform-wide. */
  dailyCreations: number;
  /** Per client prefix (IPv6 /64, IPv4 /32): per hour and per day. */
  perPrefixHour: number;
  perPrefixDay: number;
  /** Per client network (IPv6 /48, IPv4 /24) per hour (rotating addresses in one network). */
  perNetworkHour: number;
  /** Live model calls per demo; afterwards recorded responses are served. */
  aiCallsPerDemo: number;
  /** Live model calls per UTC day across all demos. */
  aiCallsPerDay: number;
  /** Mutating requests per demo (storage guard), and of those the KB writes (embeddings). */
  writesPerDemo: number;
  kbWritesPerDemo: number;
  /** Sweeper period (expired and orphaned demos). */
  sweepIntervalMs: number;
  /** Delay before the second purge pass that catches writes racing the first one. */
  finalPassDelayMs: number;
}

const MINUTE = 60_000;

export const DEFAULT_DEMO_LIMITS: DemoLimits = {
  enabled: true,
  ttlMs: DEMO_TTL_MINUTES * MINUTE,
  maxConcurrent: 20,
  dailyCreations: 200,
  perPrefixHour: 3,
  perPrefixDay: 8,
  perNetworkHour: 10,
  aiCallsPerDemo: 8,
  aiCallsPerDay: 90,
  writesPerDemo: 300,
  kbWritesPerDemo: 10,
  sweepIntervalMs: 5 * MINUTE,
  finalPassDelayMs: 2 * MINUTE,
};

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')
  .optional();
const positive = z.coerce.number().int().positive().optional();

const envSchema = z.object({
  DEMO_ENABLED: bool,
  DEMO_TTL_MINUTES: z.coerce.number().int().min(5).max(240).optional(),
  DEMO_MAX_CONCURRENT: z.coerce.number().int().min(1).max(200).optional(),
  DEMO_DAILY_CREATIONS: positive,
  DEMO_AI_CALLS_PER_DEMO: z.coerce.number().int().min(0).max(100).optional(),
  DEMO_AI_CALLS_PER_DAY: z.coerce.number().int().min(0).optional(),
});

/**
 * Limits from the environment (all optional; invalid values fail at boot like the main config).
 * `DEMO_ENABLED=false` is the kill switch: the endpoints answer 404 and nothing is seeded.
 */
export function demoLimitsFromEnv(env: NodeJS.ProcessEnv): DemoLimits {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid demo configuration: ${issues.join('; ')}`);
  }
  const e = parsed.data;
  return {
    ...DEFAULT_DEMO_LIMITS,
    ...(e.DEMO_ENABLED !== undefined ? { enabled: e.DEMO_ENABLED } : {}),
    ...(e.DEMO_TTL_MINUTES !== undefined ? { ttlMs: e.DEMO_TTL_MINUTES * MINUTE } : {}),
    ...(e.DEMO_MAX_CONCURRENT !== undefined ? { maxConcurrent: e.DEMO_MAX_CONCURRENT } : {}),
    ...(e.DEMO_DAILY_CREATIONS !== undefined ? { dailyCreations: e.DEMO_DAILY_CREATIONS } : {}),
    ...(e.DEMO_AI_CALLS_PER_DEMO !== undefined ? { aiCallsPerDemo: e.DEMO_AI_CALLS_PER_DEMO } : {}),
    ...(e.DEMO_AI_CALLS_PER_DAY !== undefined ? { aiCallsPerDay: e.DEMO_AI_CALLS_PER_DAY } : {}),
  };
}

/** Reserved domain of every demo account (RFC 2606 `.invalid`: no mail can ever reach it). */
export const DEMO_EMAIL_DOMAIN = 'demo.resolve.invalid';
/** The visitor's account address encodes the session, so orphans can always be traced back. */
export const demoEmail = (sessionId: string, member: string): string =>
  `${member}+${sessionId.toLowerCase()}@${DEMO_EMAIL_DOMAIN}`;
export const isDemoAddress = (email: string): boolean =>
  email.trim().toLowerCase().endsWith(`@${DEMO_EMAIL_DOMAIN}`);
/** Session id from a demo account address (orphan sweep). */
export function sessionOfDemoEmail(email: string): string | null {
  const m = /^[a-z]+\+([0-9a-hjkmnp-tv-z]{26})@demo\.resolve\.invalid$/.exec(email.toLowerCase());
  return m?.[1] ? m[1].toUpperCase() : null;
}
/** Marker in `workspaces.plan`: a demo workspace is recognisable in the system of record. */
export const DEMO_PLAN = 'demo';
