import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { CircuitBreaker, CircuitOpenError } from '../../../infra/resilience/circuit-breaker.js';
import { ensureModelFiles, LOCAL_MODEL_ID } from './model-files.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingUnavailableError,
  guardVectors,
  prepareInputs,
  type EmbeddingProvider,
  type EmbedOptions,
} from './provider.js';

export interface LocalEmbeddingsOptions {
  cacheDir: string;
  /** Download missing model files (default true); false makes a missing model a clear error. */
  allowDownload?: boolean;
  /** Worker threads (default 1). Each holds its own ONNX session (~120 MB). */
  poolSize?: number;
  /** Texts per inference call (default 16). */
  batchSize?: number;
  timeoutMs?: number;
}

// Runs in a worker thread so ONNX inference never blocks the API event loop. CommonJS eval
// source: it loads transformers.js from the absolute URL resolved by the main thread and the
// model strictly from the local, hash-verified files (no network).
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const t = await import(workerData.moduleUrl);
  t.env.allowRemoteModels = false;
  t.env.allowLocalModels = true;
  t.env.useFSCache = false;
  t.env.localModelPath = workerData.modelRoot + '/';
  const extractor = await t.pipeline('feature-extraction', workerData.modelId, { dtype: 'q8' });
  parentPort.on('message', async (msg) => {
    try {
      const out = await extractor(msg.texts, { pooling: 'cls', normalize: true });
      const data = new Float32Array(out.data);
      parentPort.postMessage({ id: msg.id, ok: true, data, dims: out.dims }, [data.buffer]);
    } catch (e) {
      parentPort.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e) });
    }
  });
  parentPort.postMessage({ ready: true });
})().catch((e) => parentPort.postMessage({ fatal: String((e && e.message) || e) }));
`;

interface Pending {
  resolve: (v: Float32Array[]) => void;
  reject: (e: unknown) => void;
  count: number;
  timer: NodeJS.Timeout;
}

interface WorkerMessage {
  id?: number;
  ok?: boolean;
  data?: Float32Array;
  dims?: number[];
  error?: string;
  ready?: boolean;
  fatal?: string;
}

class ModelWorker {
  private readonly pending = new Map<number, Pending>();
  private seq = 0;
  readonly ready: Promise<void>;
  private dead: Error | undefined;
  inFlight = 0;

  constructor(
    private readonly worker: Worker,
    private readonly timeoutMs: number,
    private readonly dimensions: number,
  ) {
    this.ready = new Promise<void>((resolve, reject) => {
      worker.on('message', (msg: WorkerMessage) => {
        if (msg.ready) {
          resolve();
          return;
        }
        if (msg.fatal) {
          const err = new EmbeddingUnavailableError(
            `local embedding model failed to load: ${msg.fatal}`,
          );
          this.fail(err);
          reject(err);
          return;
        }
        if (msg.id === undefined) return;
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        this.inFlight--;
        if (!msg.ok || !msg.data || !msg.dims) {
          p.reject(
            new EmbeddingUnavailableError(`local embedding failed: ${msg.error ?? 'no output'}`),
          );
          return;
        }
        const [rows, dims] = msg.dims;
        const data = msg.data;
        const vectors = Array.from({ length: rows ?? 0 }, (_, r) =>
          data.subarray(r * (dims ?? 0), (r + 1) * (dims ?? 0)),
        );
        try {
          p.resolve(guardVectors(vectors, p.count, this.dimensions));
        } catch (err) {
          p.reject(err);
        }
      });
      worker.on('error', (err) => {
        const e = new EmbeddingUnavailableError(`local embedding worker crashed: ${err.message}`);
        this.fail(e);
        reject(e);
      });
      worker.on('exit', () => {
        const e = new EmbeddingUnavailableError('local embedding worker exited');
        this.fail(e);
        reject(e);
      });
    });
    this.ready.catch(() => undefined);
  }

  get alive(): boolean {
    return this.dead === undefined;
  }

  private fail(err: Error): void {
    this.dead ??= err;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
    this.inFlight = 0;
  }

  async run(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    await this.ready;
    if (this.dead) throw this.dead;
    const id = ++this.seq;
    this.inFlight++;
    return new Promise<Float32Array[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.inFlight--;
        reject(
          new EmbeddingUnavailableError(
            `local embedding timed out after ${String(this.timeoutMs)} ms`,
          ),
        );
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, count: texts.length, timer });
      signal?.addEventListener(
        'abort',
        () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          this.inFlight--;
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        },
        { once: true },
      );
      this.worker.postMessage({ id, texts });
    });
  }

  async terminate(): Promise<void> {
    await this.worker.terminate();
  }
}

const require = createRequire(import.meta.url);

/**
 * transformers.js embeddings in a worker-thread pool (development, tests, CI). The ONNX model
 * needs ~250 MB of RSS, which is why production config rejects this provider (ADR-0016).
 * Workers start lazily on the first call; a crashed worker is replaced on the next call.
 */
export class LocalEmbeddings implements EmbeddingProvider {
  readonly name = 'local';
  readonly model = EMBEDDING_MODEL;
  readonly dimensions = EMBEDDING_DIMENSIONS;
  private workers: ModelWorker[] = [];
  private starting: Promise<void> | undefined;
  private readonly breaker = new CircuitBreaker('local-embeddings', { openMs: 5_000 });
  private readonly batchSize: number;
  private closed = false;

  constructor(private readonly opts: LocalEmbeddingsOptions) {
    this.batchSize = Math.max(1, opts.batchSize ?? 16);
  }

  circuitState() {
    return this.breaker.state;
  }

  private async start(): Promise<void> {
    const root = await ensureModelFiles(this.opts.cacheDir, {
      ...(this.opts.allowDownload === undefined ? {} : { allowDownload: this.opts.allowDownload }),
    }).catch((err: unknown) => {
      throw new EmbeddingUnavailableError(
        err instanceof Error ? err.message : String(err),
        undefined,
        {
          cause: err,
        },
      );
    });
    const moduleUrl = pathToFileURL(require.resolve('@huggingface/transformers')).href;
    const size = Math.max(1, this.opts.poolSize ?? 1);
    const workers = Array.from(
      { length: size },
      () =>
        new ModelWorker(
          new Worker(WORKER_SOURCE, {
            eval: true,
            workerData: { moduleUrl, modelRoot: root, modelId: LOCAL_MODEL_ID },
            stdout: true,
            stderr: true,
          }),
          this.opts.timeoutMs ?? 120_000,
          this.dimensions,
        ),
    );
    await Promise.all(workers.map((w) => w.ready));
    this.workers = workers;
  }

  private async pool(): Promise<ModelWorker[]> {
    if (this.closed) throw new EmbeddingUnavailableError('local embeddings are closed');
    const dead = this.workers.filter((w) => !w.alive);
    if (this.workers.length === 0 || dead.length > 0) {
      await Promise.all(dead.map((w) => w.terminate()));
      this.workers = this.workers.filter((w) => w.alive);
      this.starting ??= this.start().finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    }
    return this.workers;
  }

  async embed(texts: readonly string[], opts: EmbedOptions): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const inputs = prepareInputs(texts, opts);
    try {
      return await this.breaker.run(async () => {
        const workers = await this.pool();
        const batches: string[][] = [];
        for (let i = 0; i < inputs.length; i += this.batchSize) {
          batches.push(inputs.slice(i, i + this.batchSize));
        }
        const results = await Promise.all(
          batches.map((batch) => {
            const w = workers.reduce((a, b) => (b.inFlight < a.inFlight ? b : a));
            return w.run(batch, opts.signal);
          }),
        );
        return results.flat();
      });
    } catch (err) {
      if (err instanceof CircuitOpenError) {
        throw new EmbeddingUnavailableError('local embeddings are temporarily unavailable');
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.starting?.catch(() => undefined);
    await Promise.all(this.workers.map((w) => w.terminate()));
    this.workers = [];
  }
}
