import { CircuitBreaker, CircuitOpenError } from '../../../infra/resilience/circuit-breaker.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingResponseError,
  EmbeddingUnavailableError,
  guardVectors,
  prepareInputs,
  type EmbeddingProvider,
  type EmbedOptions,
} from './provider.js';

export const WORKERS_AI_MODEL_PATH = '@cf/baai/bge-small-en-v1.5';
/** Workers AI accepts up to 100 texts per call; smaller batches keep each call fast. */
export const WORKERS_AI_MAX_BATCH = 100;

export interface WorkersAiOptions {
  accountId: string;
  apiToken: string;
  /** Default https://api.cloudflare.com/client/v4 (tests point it at a local stub). */
  baseUrl?: string;
  timeoutMs?: number;
  batchSize?: number;
  /** Client-side request rate cap (default 300/min); a 429 also opens the circuit. */
  maxRequestsPerMinute?: number;
  breaker?: CircuitBreaker;
  fetchImpl?: typeof fetch;
}

/**
 * Keeps requests under a per-minute cap with a token bucket (Phase 9): tokens refill at the cap's
 * rate up to a small burst. Interactive query embeddings may take any token; ingestion leaves
 * `queryReserve` tokens for them, so a search never queues behind a document being indexed (the
 * old even spacing put every query up to one interval, 200 ms, behind the previous request).
 * Waiting is abortable.
 */
export class RequestPacer {
  private tokens: number;
  private last = Date.now();

  constructor(
    private readonly intervalMs: number,
    private readonly burst = 10,
    private readonly queryReserve = 3,
  ) {
    this.tokens = burst;
  }

  private refill(now: number): void {
    this.tokens = Math.min(this.burst, this.tokens + (now - this.last) / this.intervalMs);
    this.last = now;
  }

  async acquire(signal?: AbortSignal, purpose: 'query' | 'document' = 'document'): Promise<void> {
    const floor = purpose === 'query' ? 1 : 1 + this.queryReserve;
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
      }
      this.refill(Date.now());
      if (this.tokens >= floor) {
        this.tokens -= 1;
        return;
      }
      const wait = Math.max(1, Math.ceil((floor - this.tokens) * this.intervalMs));
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, wait);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
          },
          { once: true },
        );
      });
    }
  }
}

interface WorkersAiResponse {
  success?: boolean;
  result?: { shape?: number[]; data?: number[][] };
  errors?: { code?: number; message?: string }[];
}

function retryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 10 * 60_000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.min(date - Date.now(), 10 * 60_000));
}

/**
 * Cloudflare Workers AI embeddings over the REST API (production; ADR-0016: no ML in the API
 * process). The API token is only ever sent in the Authorization header and never logged.
 */
export class WorkersAiEmbeddings implements EmbeddingProvider {
  readonly name = 'workers-ai';
  readonly model = EMBEDDING_MODEL;
  readonly dimensions = EMBEDDING_DIMENSIONS;
  private readonly url: string;
  private readonly breaker: CircuitBreaker;
  private readonly pacer: RequestPacer;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: WorkersAiOptions) {
    if (!opts.accountId || !opts.apiToken) {
      throw new Error('Workers AI embeddings need CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
    }
    if (!/^[A-Za-z0-9]+$/.test(opts.accountId)) throw new Error('invalid CLOUDFLARE_ACCOUNT_ID');
    const base = (opts.baseUrl ?? 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
    this.url = `${base}/accounts/${opts.accountId}/ai/run/${WORKERS_AI_MODEL_PATH}`;
    this.breaker = opts.breaker ?? new CircuitBreaker('workers-ai-embeddings');
    this.pacer = new RequestPacer(60_000 / (opts.maxRequestsPerMinute ?? 300));
    this.batchSize = Math.min(WORKERS_AI_MAX_BATCH, Math.max(1, opts.batchSize ?? 32));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  circuitState() {
    return this.breaker.state;
  }

  async close(): Promise<void> {
    // Stateless HTTP client.
  }

  async embed(texts: readonly string[], opts: EmbedOptions): Promise<Float32Array[]> {
    const inputs = prepareInputs(texts, opts);
    const out: Float32Array[] = [];
    for (let i = 0; i < inputs.length; i += this.batchSize) {
      const batch = inputs.slice(i, i + this.batchSize);
      await this.pacer.acquire(opts.signal, opts.purpose === 'query' ? 'query' : 'document');
      try {
        out.push(...(await this.breaker.run(() => this.call(batch, opts.signal))));
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          throw new EmbeddingUnavailableError(
            'Workers AI embeddings are temporarily unavailable (circuit open)',
            Math.max(0, err.retryAt - Date.now()),
          );
        }
        throw err;
      }
    }
    return out;
  }

  private async call(batch: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.opts.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: batch, pooling: 'cls' }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      const timedOut = timeout.aborted;
      throw new EmbeddingUnavailableError(
        timedOut
          ? `Workers AI embeddings timed out after ${String(this.timeoutMs)} ms`
          : 'Workers AI embeddings request failed (network)',
        undefined,
        { cause: err },
      );
    }
    if (res.status === 429) {
      await res.body?.cancel();
      throw new EmbeddingUnavailableError(
        'Workers AI rate limit reached (429)',
        retryAfter(res.headers.get('retry-after')) ?? 60_000,
      );
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new EmbeddingUnavailableError(
        `Workers AI rejected the credentials (${String(res.status)}); check CLOUDFLARE_API_TOKEN (needs Workers AI read/edit) and CLOUDFLARE_ACCOUNT_ID`,
      );
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new EmbeddingUnavailableError(`Workers AI embeddings failed (${String(res.status)})`);
    }
    let body: WorkersAiResponse;
    try {
      body = (await res.json()) as WorkersAiResponse;
    } catch {
      throw new EmbeddingResponseError('Workers AI returned invalid JSON');
    }
    if (body.success === false || !Array.isArray(body.result?.data)) {
      // Provider text is never copied into tenant-visible errors (review L7).
      throw new EmbeddingResponseError('Workers AI returned no embeddings');
    }
    return guardVectors(body.result.data, batch.length, this.dimensions);
  }
}
