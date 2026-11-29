import type { CircuitState } from '../../../infra/resilience/circuit-breaker.js';

/**
 * Embeddings provider (ADR-0011). Every provider produces the SAME model's vectors:
 * BAAI bge-small-en-v1.5, CLS pooling, L2-normalised, 384 dimensions. The model id below is
 * stored on every chunk; vectors with any other id are never mixed into a search.
 */
export const EMBEDDING_MODEL = 'baai/bge-small-en-v1.5:cls';
export const EMBEDDING_DIMENSIONS = 384;

/**
 * bge v1.5's optional retrieval instruction for short queries. The retrieval eval measured it
 * as slightly WORSE on our support KB (vector MRR 0.979 with it, 0.989 without), so queries are
 * embedded as-is; the instruction stays available for the eval's ablation (`instructed: true`).
 */
export const QUERY_INSTRUCTION = 'Represent this sentence for searching relevant passages: ';

export type EmbeddingPurpose = 'passage' | 'query';

export interface EmbedOptions {
  purpose: EmbeddingPurpose;
  signal?: AbortSignal;
  /** Prefix queries with QUERY_INSTRUCTION (eval ablation only). */
  instructed?: boolean;
}

export interface EmbeddingProvider {
  /** `workers-ai`, `local`, or a composite such as `workers-ai>local`. */
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;
  /** One L2-normalised vector per input, in order. */
  embed(texts: readonly string[], opts: EmbedOptions): Promise<Float32Array[]>;
  circuitState(): CircuitState;
  close(): Promise<void>;
}

/**
 * The provider cannot serve now (network, timeout, 429/5xx, open circuit, missing model files).
 * Retryable: ingestion jobs back off and retry; search degrades to text-only.
 */
export class EmbeddingUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'EmbeddingUnavailableError';
  }
}

/** The provider answered with something that is not a valid 384-dim vector per input. */
export class EmbeddingResponseError extends EmbeddingUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingResponseError';
  }
}

/**
 * Dimension/model guard: exactly one finite vector of `dimensions` numbers per input, then
 * L2-normalised (cosine similarity becomes a dot product).
 */
export function guardVectors(
  raw: readonly (ArrayLike<number> | undefined)[],
  expected: number,
  dimensions: number,
): Float32Array[] {
  if (raw.length !== expected) {
    throw new EmbeddingResponseError(
      `expected ${String(expected)} embeddings, received ${String(raw.length)}`,
    );
  }
  return raw.map((v, i) => {
    if (v?.length !== dimensions) {
      throw new EmbeddingResponseError(
        `embedding ${String(i)} has ${String(v?.length ?? 0)} dimensions, expected ${String(dimensions)}`,
      );
    }
    const out = new Float32Array(dimensions);
    let norm = 0;
    for (let d = 0; d < dimensions; d++) {
      const x = Number(v[d]);
      if (!Number.isFinite(x))
        throw new EmbeddingResponseError(`embedding ${String(i)} is not finite`);
      out[d] = x;
      norm += x * x;
    }
    if (norm === 0) throw new EmbeddingResponseError(`embedding ${String(i)} is a zero vector`);
    const inv = 1 / Math.sqrt(norm);
    for (let d = 0; d < dimensions; d++) out[d] = (out[d] ?? 0) * inv;
    return out;
  });
}

/** Little-endian float32 bytes for storage (BinData) and back. */
export function vectorToBuffer(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export function bufferToVector(b: Uint8Array): Float32Array {
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer);
}

/** Inputs as sent to the model (the query instruction only when explicitly requested). */
export function prepareInputs(texts: readonly string[], opts: EmbedOptions): string[] {
  return opts.purpose === 'query' && opts.instructed
    ? texts.map((t) => QUERY_INSTRUCTION + t)
    : [...texts];
}

/**
 * Tries `primary`, then `fallback` when the primary is unavailable. Both must declare the same
 * model and dimensions, otherwise construction fails (vectors of different models never mix).
 */
export class FallbackEmbeddings implements EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;

  constructor(
    private readonly primary: EmbeddingProvider,
    private readonly fallback: EmbeddingProvider,
    private readonly onFallback: (err: unknown) => void = () => undefined,
  ) {
    if (primary.model !== fallback.model || primary.dimensions !== fallback.dimensions) {
      throw new Error(
        `embedding fallback must use the same model (${primary.model}/${String(primary.dimensions)} vs ${fallback.model}/${String(fallback.dimensions)})`,
      );
    }
    this.name = `${primary.name}>${fallback.name}`;
    this.model = primary.model;
    this.dimensions = primary.dimensions;
  }

  async embed(texts: readonly string[], opts: EmbedOptions): Promise<Float32Array[]> {
    try {
      return await this.primary.embed(texts, opts);
    } catch (err) {
      if (!(err instanceof EmbeddingUnavailableError) || opts.signal?.aborted) throw err;
      this.onFallback(err);
      return this.fallback.embed(texts, opts);
    }
  }

  circuitState() {
    return this.primary.circuitState();
  }

  async close(): Promise<void> {
    await Promise.all([this.primary.close(), this.fallback.close()]);
  }
}
