import { DEMO_TTL_MINUTES } from '@resolve/shared';
import { parseDemoEnv } from '../../config/demo-config.js';

/*
 * Demo limits (ARCHITECTURE 15 memory/storage budget). Sizing for the free hosting plan
 * (docs/SCHEDULE.md): one Render instance (512 MB, 0.1 CPU), Atlas M0 (512 MB storage), Groq's
 * free tier.
 *
 * - Storage is bounded by bytes, not only by counts (release security RS-H2): a seeded demo is
 *   about 250 KB, and a visitor may add at most `writesPerDemo` changes of at most
 *   `maxBodyBytes` each, inside the demo storage tier (STORAGE_QUOTA_DEMO_MB, 2 MB, enforced by
 *   infra/storage), so 20 concurrent demos stay under about 45 MB (under 9 % of M0), and their
 *   vector matrices under 1 MB of the 64 MB cache.
 * - CPU is the scarce resource on Render free: 20 concurrent visitors is what one instance can
 *   serve next to real tenants without the p95 budgets slipping.
 * - Fair share of the slots (RS-M7): one client prefix holds at most 2 demos at a time and one
 *   network 4; once half the slots are taken, 1 and 2.
 * - AI: Groq's platform budget is 900 calls a day (AI_DAILY_BUDGET_GROQ); demos may use at most
 *   90 of them (10 %), 8 per demo, so real tenants keep 90 % whatever the demo traffic. Tokens:
 *   live demo calls draw on their own pool, `aiTokenShare` (10 %) of the provider's daily token
 *   budget (AI_DAILY_TOKEN_BUDGET_GROQ), never on the counters tenants are checked against;
 *   recorded responses cost no tokens at all.
 */
export interface DemoLimits {
  /** Off unless DEMO_ENABLED=true (RS-M1). Demo accounts stay contained either way. */
  enabled: boolean;
  ttlMs: number;
  /** Demo workspaces alive at the same time (slots). */
  maxConcurrent: number;
  /** Live demos one client prefix / network may hold at once (halved above half the slots). */
  perPrefixConcurrent: number;
  perNetworkConcurrent: number;
  /** New demos per UTC day, platform-wide. */
  dailyCreations: number;
  /** New demos per client prefix (IPv6 /64, IPv4 /32): per hour and per day. */
  perPrefixHour: number;
  perPrefixDay: number;
  /** New demos per client network (IPv6 /48, IPv4 /24) per hour (rotating addresses). */
  perNetworkHour: number;
  /** Live model calls per demo; afterwards recorded responses are served. */
  aiCallsPerDemo: number;
  /** Live model calls per UTC day across all demos. */
  aiCallsPerDay: number;
  /**
   * Daily token pool of all live demo calls, as a share of each provider's daily token budget
   * (AI_DAILY_TOKEN_BUDGET_<PROVIDER>); 0 makes every demo answer a recorded response.
   */
  aiTokenShare: number;
  /** Mutating requests per demo (storage guard), and of those the KB writes (embeddings). */
  writesPerDemo: number;
  kbWritesPerDemo: number;
  /** Largest request body a demo may send (JSON bytes). */
  maxBodyBytes: number;
  /** Sweeper period (expired and orphaned demos). */
  sweepIntervalMs: number;
  /** Delay before the second purge pass that catches writes racing the first one. */
  finalPassDelayMs: number;
}

const MINUTE = 60_000;

export const DEFAULT_DEMO_LIMITS: DemoLimits = {
  enabled: false,
  ttlMs: DEMO_TTL_MINUTES * MINUTE,
  maxConcurrent: 20,
  perPrefixConcurrent: 2,
  perNetworkConcurrent: 4,
  dailyCreations: 200,
  perPrefixHour: 2,
  perPrefixDay: 6,
  perNetworkHour: 6,
  aiCallsPerDemo: 8,
  aiCallsPerDay: 90,
  aiTokenShare: 0.1,
  writesPerDemo: 200,
  kbWritesPerDemo: 10,
  maxBodyBytes: 16_384,
  sweepIntervalMs: 5 * MINUTE,
  finalPassDelayMs: 2 * MINUTE,
};

/**
 * Limits from the environment (`config/demo-config.ts`; invalid values fail at boot like the main
 * config). The demo is OFF unless `DEMO_ENABLED=true` (release security RS-M1): when off, the
 * endpoints answer 404 and nothing is seeded, while any remaining demo accounts stay contained.
 */
export function demoLimitsFromEnv(env: NodeJS.ProcessEnv): DemoLimits {
  const e = parseDemoEnv(env);
  return {
    ...DEFAULT_DEMO_LIMITS,
    ...(e.DEMO_ENABLED !== undefined ? { enabled: e.DEMO_ENABLED } : {}),
    ...(e.DEMO_TTL_MINUTES !== undefined ? { ttlMs: e.DEMO_TTL_MINUTES * MINUTE } : {}),
    ...(e.DEMO_MAX_CONCURRENT !== undefined ? { maxConcurrent: e.DEMO_MAX_CONCURRENT } : {}),
    ...(e.DEMO_DAILY_CREATIONS !== undefined ? { dailyCreations: e.DEMO_DAILY_CREATIONS } : {}),
    ...(e.DEMO_AI_CALLS_PER_DEMO !== undefined ? { aiCallsPerDemo: e.DEMO_AI_CALLS_PER_DEMO } : {}),
    ...(e.DEMO_AI_CALLS_PER_DAY !== undefined ? { aiCallsPerDay: e.DEMO_AI_CALLS_PER_DAY } : {}),
    ...(e.DEMO_AI_TOKEN_SHARE !== undefined ? { aiTokenShare: e.DEMO_AI_TOKEN_SHARE } : {}),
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
