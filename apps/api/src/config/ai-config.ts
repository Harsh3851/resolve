import * as z from 'zod';

/**
 * AI provider configuration (Phase 5, ADR-0010). Parsed separately from the core schema and
 * merged into `Config.ai` by loadConfig. A provider without credentials is skipped, so a
 * deployment without any key boots and runs every ticket flow in manual mode.
 *
 * - GROQ_API_KEY / GROQ_MODEL: default provider (OpenAI-compatible API).
 * - GEMINI_API_KEY / GEMINI_MODEL: used only for workspaces that opted in (its free tier may use
 *   prompts to improve Google's products).
 * - Workers AI generation reuses CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN (Phase 4) with
 *   CF_AI_MODEL; also opt-in per workspace.
 * - AI_DAILY_BUDGET_<PROVIDER>: platform-wide provider requests per UTC day, kept below the free
 *   tiers (Groq about 1 000/day, Gemini Flash-Lite about 500/day). A provider over its budget is
 *   skipped like an open circuit.
 */
const positiveInt = z.coerce.number().int().positive();
const modelId = z.string().regex(/^[@A-Za-z0-9][A-Za-z0-9@/._:-]{1,99}$/, 'must be a model id');

const aiEnvSchema = z
  .object({
    GROQ_API_KEY: z.string().min(20, 'looks too short for an API key').optional(),
    GROQ_MODEL: modelId.default('openai/gpt-oss-20b'),
    GEMINI_API_KEY: z.string().min(20, 'looks too short for an API key').optional(),
    GEMINI_MODEL: modelId.default('gemini-3.1-flash-lite'),
    CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
    CLOUDFLARE_API_TOKEN: z.string().optional(),
    CF_AI_MODEL: modelId.default('@cf/meta/llama-3.1-8b-instruct'),
    AI_DAILY_BUDGET_GROQ: positiveInt.max(1_000_000).default(900),
    AI_DAILY_BUDGET_GEMINI: positiveInt.max(1_000_000).default(450),
    AI_DAILY_BUDGET_WORKERS_AI: positiveInt.max(1_000_000).default(1_000),
    /** Per-request timeout of one provider call (each call also gets the purpose budget). */
    AI_PROVIDER_TIMEOUT_MS: positiveInt.max(60_000).default(12_000),
  })
  .superRefine((env, ctx) => {
    for (const key of ['GROQ_API_KEY', 'GEMINI_API_KEY'] as const) {
      const v = env[key];
      if (v !== undefined && /\s/.test(v)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must not contain whitespace' });
      }
    }
  });

export interface AiProviderCredentials {
  groq: { apiKey: string; model: string } | null;
  gemini: { apiKey: string; model: string } | null;
  workersAi: { accountId: string; apiToken: string; model: string } | null;
}

export interface AiConfig {
  providers: AiProviderCredentials;
  dailyBudgets: { groq: number; gemini: number; 'workers-ai': number };
  providerTimeoutMs: number;
}

/** Returns the AI config, or the list of problems (`path: message`, never values). */
export function parseAiConfig(
  source: NodeJS.ProcessEnv,
): { ok: true; config: AiConfig } | { ok: false; issues: string[] } {
  const result = aiEnvSchema.safeParse(source);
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
        gemini: e.GEMINI_API_KEY ? { apiKey: e.GEMINI_API_KEY, model: e.GEMINI_MODEL } : null,
        workersAi:
          e.CLOUDFLARE_ACCOUNT_ID && e.CLOUDFLARE_API_TOKEN
            ? {
                accountId: e.CLOUDFLARE_ACCOUNT_ID,
                apiToken: e.CLOUDFLARE_API_TOKEN,
                model: e.CF_AI_MODEL,
              }
            : null,
      },
      dailyBudgets: {
        groq: e.AI_DAILY_BUDGET_GROQ,
        gemini: e.AI_DAILY_BUDGET_GEMINI,
        'workers-ai': e.AI_DAILY_BUDGET_WORKERS_AI,
      },
      providerTimeoutMs: e.AI_PROVIDER_TIMEOUT_MS,
    },
  };
}

/** No credentials: every AI call degrades to "unavailable" (tests inject providers instead). */
export const DEFAULT_AI_CONFIG: AiConfig = {
  providers: { groq: null, gemini: null, workersAi: null },
  dailyBudgets: { groq: 900, gemini: 450, 'workers-ai': 1_000 },
  providerTimeoutMs: 12_000,
};
