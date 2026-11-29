import type { Logger } from 'pino';
import type { KbConfig } from '../../../config/kb-config.js';
import { LocalEmbeddings } from './local.js';
import { defaultModelCacheDir } from './model-files.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingUnavailableError,
  FallbackEmbeddings,
  type EmbeddingProvider,
} from './provider.js';
import { WorkersAiEmbeddings } from './workers-ai.js';

/**
 * Production configured for Workers AI but without credentials: every call fails with a clear,
 * actionable error (documents show it as their index error; search degrades to text-only).
 */
export class UnconfiguredEmbeddings implements EmbeddingProvider {
  readonly name = 'workers-ai';
  readonly model = EMBEDDING_MODEL;
  readonly dimensions = EMBEDDING_DIMENSIONS;

  embed(): Promise<Float32Array[]> {
    return Promise.reject(
      new EmbeddingUnavailableError(
        'Workers AI embeddings are not configured: set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN',
      ),
    );
  }

  circuitState() {
    return 'open' as const;
  }

  async close(): Promise<void> {
    // nothing to release
  }
}

export function createEmbeddingProvider(
  cfg: KbConfig['embeddings'],
  logger: Logger,
): EmbeddingProvider {
  const local = () =>
    new LocalEmbeddings({
      cacheDir: cfg.modelCacheDir ?? defaultModelCacheDir(),
      allowDownload: cfg.allowModelDownload,
    });
  if (cfg.provider === 'local') {
    logger.info('embeddings: local transformers.js (development/test only)');
    return local();
  }
  if (!cfg.cloudflare) {
    logger.warn(
      'embeddings: Workers AI selected but CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN are not set; KB indexing is unavailable until they are',
    );
    return cfg.fallback === 'local'
      ? new FallbackEmbeddings(new UnconfiguredEmbeddings(), local())
      : new UnconfiguredEmbeddings();
  }
  const workers = new WorkersAiEmbeddings({
    accountId: cfg.cloudflare.accountId,
    apiToken: cfg.cloudflare.apiToken,
    timeoutMs: cfg.timeoutMs,
    batchSize: cfg.batchSize,
    maxRequestsPerMinute: cfg.maxRequestsPerMinute,
  });
  logger.info({ fallback: cfg.fallback }, 'embeddings: Cloudflare Workers AI');
  if (cfg.fallback === 'local') {
    return new FallbackEmbeddings(workers, local(), (err) => {
      logger.warn({ err }, 'embeddings: Workers AI unavailable, using the local fallback');
    });
  }
  return workers;
}
