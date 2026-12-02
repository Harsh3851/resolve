import * as z from 'zod';
import { withoutEmptyValues } from './env-file.js';

/**
 * Knowledge base / embeddings configuration (Phase 4, ADR-0011, ADR-0016). Parsed separately
 * from the core schema and merged into `Config.kb` by loadConfig.
 *
 * - EMBEDDINGS_PROVIDER: `workers-ai` | `local` | `auto` (default: `workers-ai` in production,
 *   otherwise `auto` = Workers AI when Cloudflare credentials are set, else local).
 *   Production rejects `local` at boot: the ONNX model does not fit the 512 MB instance.
 * - EMBEDDINGS_FALLBACK: `local` | `none` (default `none`; production rejects `local`).
 * - CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN: Workers AI credentials. Missing in
 *   production is not a boot failure (the KB is optional for a first deploy): ingestion then
 *   fails per document with a clear "not configured" error and search degrades to text-only.
 */
const positiveInt = z.coerce.number().int().positive();

const kbEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    EMBEDDINGS_PROVIDER: z.enum(['workers-ai', 'local', 'auto']).optional(),
    EMBEDDINGS_FALLBACK: z.enum(['local', 'none']).default('none'),
    CLOUDFLARE_ACCOUNT_ID: z
      .string()
      .regex(/^[A-Za-z0-9]{8,64}$/, 'must be the 32-character Cloudflare account id')
      .optional(),
    CLOUDFLARE_API_TOKEN: z
      .string()
      .min(20, 'looks too short for a Cloudflare API token')
      .optional(),
    /** Where the local model is cached (default ~/.cache/resolve/models). */
    EMBEDDINGS_MODEL_CACHE: z.string().min(1).optional(),
    /** Set to false on machines that must never download the local model (CI after warm-up). */
    EMBEDDINGS_MODEL_DOWNLOAD: z.enum(['true', 'false']).default('true'),
    EMBEDDINGS_TIMEOUT_MS: positiveInt.max(120_000).default(10_000),
    EMBEDDINGS_BATCH_SIZE: positiveInt.max(100).default(32),
    EMBEDDINGS_MAX_RPM: positiveInt.max(10_000).default(300),
    /** Vector cache (LRU) byte cap in MB (ADR-0011: 64 in production). */
    KB_VECTOR_CACHE_MB: positiveInt.max(1_024).default(64),
    KB_MAX_CHUNKS_PER_WORKSPACE: positiveInt.max(1_000_000).default(20_000),
    /**
     * Chunks one workspace may embed per UTC day (shared provider budget, review M7). The three
     * daily caps sit below the Workers AI free allocation (10 000 neurons/day, about 15 500
     * bge-small chunks): workspace 3 000 < owner account 4 000 < platform 12 000, and the
     * remaining headroom (about 3 500 chunk-equivalents) stays for interactive query embeddings,
     * which are short and never counted against these caps.
     */
    KB_EMBED_DAILY_CHUNKS: positiveInt.max(10_000_000).default(3_000),
    /** Chunks all the workspaces of one owner account may embed per UTC day (release fixes). */
    KB_EMBED_OWNER_DAILY_CHUNKS: positiveInt.max(10_000_000).default(4_000),
    /** Chunks the whole platform may embed per UTC day (release sweep RS-H2). */
    KB_EMBED_PLATFORM_DAILY_CHUNKS: positiveInt.max(100_000_000).default(12_000),
    /** Concurrent jobs per process (512 MB instance: 2). */
    JOBS_CONCURRENCY: positiveInt.max(32).default(2),
  })
  .superRefine((env, ctx) => {
    if (Boolean(env.CLOUDFLARE_ACCOUNT_ID) !== Boolean(env.CLOUDFLARE_API_TOKEN)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CLOUDFLARE_API_TOKEN'],
        message: 'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set together',
      });
    }
    if (env.NODE_ENV !== 'production') return;
    if (env.EMBEDDINGS_PROVIDER === 'local' || env.EMBEDDINGS_PROVIDER === 'auto') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMBEDDINGS_PROVIDER'],
        message:
          'production must use workers-ai (no in-process ML on the 512 MB instance, ADR-0016)',
      });
    }
    if (env.EMBEDDINGS_FALLBACK === 'local') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMBEDDINGS_FALLBACK'],
        message: 'the local fallback is not allowed in production (ADR-0016)',
      });
    }
  });

/** Every environment variable this module reads (config completeness test, Phase 9). */
export const KB_ENV_KEYS: readonly string[] = Object.keys(kbEnvSchema.shape);

export interface KbConfig {
  embeddings: {
    provider: 'workers-ai' | 'local';
    fallback: 'local' | 'none';
    cloudflare: { accountId: string; apiToken: string } | null;
    modelCacheDir: string | null;
    allowModelDownload: boolean;
    timeoutMs: number;
    batchSize: number;
    maxRequestsPerMinute: number;
  };
  vectorCacheBytes: number;
  maxChunksPerWorkspace: number;
  dailyEmbeddingQuota: number;
  /** Daily chunks per owner account across its workspaces (default 4 000). */
  ownerDailyEmbeddings?: number;
  /** Daily chunks for the whole platform (default 12 000). */
  platformDailyEmbeddings?: number;
  jobsConcurrency: number;
}

/** Returns the KB config, or the list of problems (`path: message`, never values). */
export function parseKbConfig(
  source: NodeJS.ProcessEnv,
): { ok: true; config: KbConfig } | { ok: false; issues: string[] } {
  const result = kbEnvSchema.safeParse(withoutEmptyValues(source));
  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    };
  }
  const e = result.data;
  const cloudflare =
    e.CLOUDFLARE_ACCOUNT_ID && e.CLOUDFLARE_API_TOKEN
      ? { accountId: e.CLOUDFLARE_ACCOUNT_ID, apiToken: e.CLOUDFLARE_API_TOKEN }
      : null;
  const requested = e.EMBEDDINGS_PROVIDER ?? (e.NODE_ENV === 'production' ? 'workers-ai' : 'auto');
  const provider = requested === 'auto' ? (cloudflare ? 'workers-ai' : 'local') : requested;
  return {
    ok: true,
    config: {
      embeddings: {
        provider,
        fallback: e.EMBEDDINGS_FALLBACK,
        cloudflare,
        modelCacheDir: e.EMBEDDINGS_MODEL_CACHE ?? null,
        allowModelDownload: e.EMBEDDINGS_MODEL_DOWNLOAD === 'true',
        timeoutMs: e.EMBEDDINGS_TIMEOUT_MS,
        batchSize: e.EMBEDDINGS_BATCH_SIZE,
        maxRequestsPerMinute: e.EMBEDDINGS_MAX_RPM,
      },
      vectorCacheBytes: e.KB_VECTOR_CACHE_MB * 1024 * 1024,
      maxChunksPerWorkspace: e.KB_MAX_CHUNKS_PER_WORKSPACE,
      dailyEmbeddingQuota: e.KB_EMBED_DAILY_CHUNKS,
      ownerDailyEmbeddings: e.KB_EMBED_OWNER_DAILY_CHUNKS,
      platformDailyEmbeddings: e.KB_EMBED_PLATFORM_DAILY_CHUNKS,
      jobsConcurrency: e.JOBS_CONCURRENCY,
    },
  };
}

/** Development/test defaults (compose uses them when no KB config is passed). */
export const DEFAULT_KB_CONFIG: KbConfig = {
  embeddings: {
    provider: 'local',
    fallback: 'none',
    cloudflare: null,
    modelCacheDir: null,
    allowModelDownload: true,
    timeoutMs: 10_000,
    batchSize: 32,
    maxRequestsPerMinute: 300,
  },
  vectorCacheBytes: 64 * 1024 * 1024,
  maxChunksPerWorkspace: 20_000,
  dailyEmbeddingQuota: 3_000,
  ownerDailyEmbeddings: 4_000,
  platformDailyEmbeddings: 12_000,
  jobsConcurrency: 2,
};
