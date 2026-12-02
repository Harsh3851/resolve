import * as z from 'zod';
import { withoutEmptyValues } from './env-file.js';

/**
 * AI provider configuration (Phase 5, ADR-0010). Parsed separately from the core schema and
 * merged into `Config.ai` by loadConfig. A provider without credentials is skipped, so a
 * deployment without any key boots and runs every ticket flow in manual mode.
 *
 * - GROQ_API_KEY / GROQ_MODEL: default provider (OpenAI-compatible API).
 * - GEMINI_API_KEY / GEMINI_MODEL: off unless AI_GEMINI_ENABLED=true, then used only for
 *   workspaces that opted in (its free tier may use prompts to improve Google's products);
 *   production also needs AI_GEMINI_PAID_TIER=true or it refuses to boot.
 * - Workers AI generation (AI_WORKERS_AI_ENABLED=true) reuses CLOUDFLARE_ACCOUNT_ID /
 *   CLOUDFLARE_API_TOKEN (Phase 4) with CF_AI_MODEL; also opt-in per workspace.
 * - GROQ_DRAFT_MODEL: tried first for drafts (default openai/gpt-oss-120b), then GROQ_MODEL.
 * - AI_DAILY_BUDGET_<PROVIDER>: platform-wide provider requests per UTC day, kept below the free
 *   tiers (Groq about 1 000/day, Gemini Flash-Lite about 500/day). A provider over its budget is
 *   skipped like an open circuit.
 * - AI_DAILY_TOKEN_BUDGET_GROQ: platform-wide Groq tokens (prompt + completion, as reported by
 *   the API) per UTC day, below the free tier's ~200 000 tokens/day per organisation. Checked with
 *   an estimate before each call; when spent, Groq is skipped like an open circuit.
 * - AI_CHAT_TOKEN_SHARE: the share of that token budget AI-first widget chat may use (ADR-0019,
 *   default 0.5): chat answers stop (and hand over) once the day's Groq tokens reach it, so agent
 *   drafts and triage always keep the rest.
 * - AI_TENANT_ENABLE_ALLOWED: operator switch for tenant AI (release security RS-M6). Off by
 *   default in production until the subprocessor register passes legal review: workspaces cannot
 *   enable AI and no provider is called for them, even if they enabled it earlier.
 */
const positiveInt = z.coerce.number().int().positive();
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const modelId = z.string().regex(/^[@A-Za-z0-9][A-Za-z0-9@/._:-]{1,99}$/, 'must be a model id');

const aiEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    GROQ_API_KEY: z.string().min(20, 'looks too short for an API key').optional(),
    GROQ_MODEL: modelId.default('openai/gpt-oss-20b'),
    /** Preferred Groq model for drafts (falls back to GROQ_MODEL); `none` disables it. */
    GROQ_DRAFT_MODEL: z.union([modelId, z.literal('none')]).default('openai/gpt-oss-120b'),
    GEMINI_API_KEY: z.string().min(20, 'looks too short for an API key').optional(),
    GEMINI_MODEL: modelId.default('gemini-3.1-flash-lite'),
    /** Gemini is never used unless this is true (and a workspace opts in). */
    AI_GEMINI_ENABLED: bool.default(false),
    /**
     * Production only: confirms the key belongs to a PAID Gemini project (the free tier may use
     * prompts to improve Google products). Production refuses AI_GEMINI_ENABLED without it.
     */
    AI_GEMINI_PAID_TIER: bool.default(false),
    /** Workers AI text generation (opt-in per workspace); embeddings are configured separately. */
    AI_WORKERS_AI_ENABLED: bool.default(false),
    CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
    CLOUDFLARE_API_TOKEN: z.string().optional(),
    CF_AI_MODEL: modelId.default('@cf/meta/llama-3.1-8b-instruct'),
    AI_DAILY_BUDGET_GROQ: positiveInt.max(1_000_000).default(900),
    AI_DAILY_BUDGET_GEMINI: positiveInt.max(1_000_000).default(450),
    AI_DAILY_BUDGET_WORKERS_AI: positiveInt.max(1_000_000).default(1_000),
    /** Groq tokens per UTC day, platform-wide (free tier: about 200 000 per organisation). */
    AI_DAILY_TOKEN_BUDGET_GROQ: positiveInt.max(1_000_000_000).default(180_000),
    /** Share of the daily Groq token budget AI-first widget chat may use (ADR-0019). */
    AI_CHAT_TOKEN_SHARE: z.coerce.number().gt(0).max(1).default(0.5),
    /**
     * Fair share: the most of each provider's daily budget one workspace may use (0-1), so a few
     * busy tenants cannot drain the shared free tier for everyone.
     */
    AI_WORKSPACE_BUDGET_SHARE: z.coerce.number().gt(0).max(1).default(0.25),
    /**
     * TEST ONLY: replay recorded model output from this directory instead of calling providers
     * (modules/ai/providers/replay.ts). Refused unless NODE_ENV=test.
     */
    AI_REPLAY_CASSETTES: z.string().min(1).optional(),
    /** Per-request timeout of one provider call (each call also gets the purpose budget). */
    AI_PROVIDER_TIMEOUT_MS: positiveInt.max(60_000).default(12_000),
    /**
     * Operator switch: may workspaces use AI on this deployment? Default false in production
     * (docs/legal/subprocessors.md: no real tenant may enable AI before legal review), true in
     * development and test.
     */
    AI_TENANT_ENABLE_ALLOWED: bool.optional(),
  })
  .superRefine((env, ctx) => {
    for (const key of ['GROQ_API_KEY', 'GEMINI_API_KEY'] as const) {
      const v = env[key];
      if (v !== undefined && /\s/.test(v)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must not contain whitespace' });
      }
    }
    if (env.AI_GEMINI_ENABLED && !env.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'is required when AI_GEMINI_ENABLED=true',
      });
    }
    if (env.AI_WORKERS_AI_ENABLED && !(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CLOUDFLARE_API_TOKEN'],
        message:
          'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required when AI_WORKERS_AI_ENABLED=true',
      });
    }
    if (env.AI_REPLAY_CASSETTES !== undefined && env.NODE_ENV !== 'test') {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_REPLAY_CASSETTES'],
        message: 'is a test-only setting and requires NODE_ENV=test',
      });
    }
    if (env.NODE_ENV === 'production' && env.AI_GEMINI_ENABLED && !env.AI_GEMINI_PAID_TIER) {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_GEMINI_PAID_TIER'],
        message:
          'production may enable Gemini only for a paid project (set AI_GEMINI_PAID_TIER=true after checking the terms, ADR-0010)',
      });
    }
  });

/** Every environment variable this module reads (config completeness test, Phase 9). */
export const AI_ENV_KEYS: readonly string[] = Object.keys(aiEnvSchema.shape);

export interface AiProviderCredentials {
  groq: { apiKey: string; model: string } | null;
  gemini: { apiKey: string; model: string } | null;
  workersAi: { accountId: string; apiToken: string; model: string } | null;
}

export interface AiConfig {
  providers: AiProviderCredentials;
  /** Models tried first for drafts, per provider (then the provider's default model). */
  draftModels: Partial<Record<'groq' | 'gemini' | 'workers-ai', string[]>>;
  dailyBudgets: { groq: number; gemini: number; 'workers-ai': number };
  /** Daily token budgets per provider (prompt + completion); a provider without one is uncapped. */
  dailyTokenBudgets?: Partial<Record<'groq' | 'gemini' | 'workers-ai', number>>;
  /** Share of the Groq token budget AI-first widget chat may use (default 0.5). */
  chatTokenShare?: number;
  providerTimeoutMs: number;
  workspaceBudgetShare: number;
  /** Test-only replay directory (NODE_ENV=test), else null. */
  replayDir: string | null;
  /** AI_GEMINI_PAID_TIER: Gemini runs on a paid project (required for Gemini in production). */
  geminiPaidTier?: boolean;
  /**
   * AI_TENANT_ENABLE_ALLOWED: workspaces may enable and use AI. When absent the AI module
   * treats it as false in production and true elsewhere.
   */
  tenantEnableAllowed?: boolean;
}

/** Returns the AI config, or the list of problems (`path: message`, never values). */
export function parseAiConfig(
  source: NodeJS.ProcessEnv,
): { ok: true; config: AiConfig } | { ok: false; issues: string[] } {
  const result = aiEnvSchema.safeParse(withoutEmptyValues(source));
  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    };
  }
  const e = result.data;
  return {
    ok: true,
    config: {
      providers: {
        groq: e.GROQ_API_KEY ? { apiKey: e.GROQ_API_KEY, model: e.GROQ_MODEL } : null,
        gemini:
          e.AI_GEMINI_ENABLED && e.GEMINI_API_KEY
            ? { apiKey: e.GEMINI_API_KEY, model: e.GEMINI_MODEL }
            : null,
        workersAi:
          e.AI_WORKERS_AI_ENABLED && e.CLOUDFLARE_ACCOUNT_ID && e.CLOUDFLARE_API_TOKEN
            ? {
                accountId: e.CLOUDFLARE_ACCOUNT_ID,
                apiToken: e.CLOUDFLARE_API_TOKEN,
                model: e.CF_AI_MODEL,
              }
            : null,
      },
      draftModels:
        e.GROQ_API_KEY && e.GROQ_DRAFT_MODEL !== 'none' ? { groq: [e.GROQ_DRAFT_MODEL] } : {},
      dailyBudgets: {
        groq: e.AI_DAILY_BUDGET_GROQ,
        gemini: e.AI_DAILY_BUDGET_GEMINI,
        'workers-ai': e.AI_DAILY_BUDGET_WORKERS_AI,
      },
      dailyTokenBudgets: { groq: e.AI_DAILY_TOKEN_BUDGET_GROQ },
      chatTokenShare: e.AI_CHAT_TOKEN_SHARE,
      providerTimeoutMs: e.AI_PROVIDER_TIMEOUT_MS,
      workspaceBudgetShare: e.AI_WORKSPACE_BUDGET_SHARE,
      replayDir: e.AI_REPLAY_CASSETTES ?? null,
      geminiPaidTier: e.AI_GEMINI_PAID_TIER,
      tenantEnableAllowed: e.AI_TENANT_ENABLE_ALLOWED ?? e.NODE_ENV !== 'production',
    },
  };
}

/** No credentials: every AI call degrades to "unavailable" (tests inject providers instead). */
export const DEFAULT_AI_CONFIG: AiConfig = {
  providers: { groq: null, gemini: null, workersAi: null },
  draftModels: {},
  dailyBudgets: { groq: 900, gemini: 450, 'workers-ai': 1_000 },
  dailyTokenBudgets: { groq: 180_000 },
  providerTimeoutMs: 12_000,
  workspaceBudgetShare: 0.25,
  replayDir: null,
};
