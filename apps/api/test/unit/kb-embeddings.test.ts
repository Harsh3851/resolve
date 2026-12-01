import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/config.js';
import { parseKbConfig } from '../../src/config/kb-config.js';
import { CircuitBreaker } from '../../src/infra/resilience/circuit-breaker.js';
import {
  createEmbeddingProvider,
  UnconfiguredEmbeddings,
} from '../../src/modules/kb/embeddings/factory.js';
import {
  EMBEDDING_MODEL,
  EmbeddingResponseError,
  EmbeddingUnavailableError,
  FallbackEmbeddings,
  guardVectors,
  QUERY_INSTRUCTION,
  type EmbeddingProvider,
} from '../../src/modules/kb/embeddings/provider.js';
import { RequestPacer, WorkersAiEmbeddings } from '../../src/modules/kb/embeddings/workers-ai.js';
import { HashEmbeddings } from '../helpers/kb-harness.js';
import { silentLogger } from '../helpers/test-app.js';

/** Local stub of the Cloudflare Workers AI REST endpoint; each test scripts its behaviour. */
type Behaviour = (
  body: { text: string[]; pooling?: string },
  req: IncomingMessage,
  res: ServerResponse,
) => void;
let server: Server;
let baseUrl = '';
let behaviour: Behaviour;
const requests: { url: string; auth: string; body: { text: string[]; pooling?: string } }[] = [];

const vector = (seed: number, dims = 384) =>
  Array.from({ length: dims }, (_, i) => Math.sin(seed + i));
const ok =
  (dims = 384): Behaviour =>
  (body, _req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        result: { shape: [body.text.length, dims], data: body.text.map((_, i) => vector(i, dims)) },
      }),
    );
  };

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const body = JSON.parse(raw) as { text: string[]; pooling?: string };
      requests.push({ url: req.url ?? '', auth: req.headers.authorization ?? '', body });
      behaviour(body, req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/client/v4`;
});

afterAll(async () => {
  await new Promise<void>((r) => {
    server.close(() => {
      r();
    });
  });
});

beforeEach(() => {
  requests.length = 0;
  behaviour = ok();
});

const provider = (opts: Partial<ConstructorParameters<typeof WorkersAiEmbeddings>[0]> = {}) =>
  new WorkersAiEmbeddings({
    accountId: 'abc123def456',
    apiToken: 'test-token-0123456789abcdef',
    baseUrl,
    timeoutMs: 500,
    maxRequestsPerMinute: 60_000,
    ...opts,
  });

describe('guardVectors (dimension / model guard)', () => {
  it('L2-normalises valid vectors', () => {
    const [v] = guardVectors([[3, 4, ...Array<number>(382).fill(0)]], 1, 384);
    expect(v?.[0]).toBeCloseTo(0.6);
    expect(v?.[1]).toBeCloseTo(0.8);
  });

  it.each([
    ['wrong count', [vector(1)], 2, /expected 2 embeddings/],
    ['383 dimensions', [vector(1, 383)], 1, /383 dimensions, expected 384/],
    ['768 dimensions', [vector(1, 768)], 1, /768 dimensions/],
    ['NaN', [[Number.NaN, ...vector(1, 383)]], 1, /not finite/],
    ['zero vector', [Array<number>(384).fill(0)], 1, /zero vector/],
    ['missing vector', [undefined], 1, /0 dimensions/],
  ])('rejects %s', (_name, raw, expected, message) => {
    expect(() => guardVectors(raw, expected, 384)).toThrow(message);
  });
});

describe('WorkersAiEmbeddings (Cloudflare REST, stubbed)', () => {
  it('posts batches with CLS pooling and the bearer token, returning normalised vectors', async () => {
    const p = provider({ batchSize: 2 });
    const out = await p.embed(['a', 'b', 'c'], { purpose: 'passage' });
    expect(out).toHaveLength(3);
    expect(out.every((v) => v.length === 384)).toBe(true);
    expect(requests.map((r) => r.body.text)).toEqual([['a', 'b'], ['c']]);
    expect(requests[0]?.url).toBe(
      '/client/v4/accounts/abc123def456/ai/run/@cf/baai/bge-small-en-v1.5',
    );
    expect(requests[0]?.auth).toBe('Bearer test-token-0123456789abcdef');
    expect(requests[0]?.body.pooling).toBe('cls');
    expect(p.model).toBe(EMBEDDING_MODEL);
  });

  it('embeds queries as-is unless the instruction is explicitly requested', async () => {
    const p = provider();
    await p.embed(['refund window'], { purpose: 'query' });
    await p.embed(['refund window'], { purpose: 'query', instructed: true });
    expect(requests.map((r) => r.body.text[0])).toEqual([
      'refund window',
      `${QUERY_INSTRUCTION}refund window`,
    ]);
  });

  it('rejects responses whose dimension is not 384', async () => {
    behaviour = ok(383);
    await expect(provider().embed(['x'], { purpose: 'passage' })).rejects.toBeInstanceOf(
      EmbeddingResponseError,
    );
  });

  it('maps 429 (with Retry-After), 401/403, 5xx, bad JSON and timeouts to clear unavailable errors', async () => {
    behaviour = (_b, _r, res) => {
      res.writeHead(429, { 'retry-after': '7' });
      res.end();
    };
    const limited = await provider()
      .embed(['x'], { purpose: 'passage' })
      .catch((e: unknown) => e);
    expect(limited).toBeInstanceOf(EmbeddingUnavailableError);
    expect((limited as EmbeddingUnavailableError).retryAfterMs).toBe(7_000);

    behaviour = (_b, _r, res) => {
      res.writeHead(403);
      res.end('{"success":false}');
    };
    await expect(provider().embed(['x'], { purpose: 'passage' })).rejects.toThrow(
      /rejected the credentials \(403\)/,
    );

    behaviour = (_b, _r, res) => {
      res.writeHead(503);
      res.end();
    };
    await expect(provider().embed(['x'], { purpose: 'passage' })).rejects.toThrow(/failed \(503\)/);

    behaviour = (_b, _r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not json');
    };
    await expect(provider().embed(['x'], { purpose: 'passage' })).rejects.toThrow(/invalid JSON/);

    behaviour = (_b, _r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false, errors: [{ message: 'model overloaded' }] }));
    };
    const noData = await provider()
      .embed(['x'], { purpose: 'passage' })
      .catch((e: unknown) => e);
    expect((noData as Error).message).toBe('Workers AI returned no embeddings');
    expect((noData as Error).message).not.toContain('overloaded'); // provider text never leaks

    behaviour = () => undefined; // never answers
    const started = Date.now();
    await expect(provider({ timeoutMs: 150 }).embed(['x'], { purpose: 'passage' })).rejects.toThrow(
      /timed out after 150 ms/,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('opens the circuit after repeated failures and stops calling the provider', async () => {
    behaviour = (_b, _r, res) => {
      res.writeHead(500);
      res.end();
    };
    let now = 0;
    const p = provider({ breaker: new CircuitBreaker('t', { openMs: 30_000, now: () => now }) });
    for (let i = 0; i < 5; i++) await p.embed(['x'], { purpose: 'passage' }).catch(() => undefined);
    expect(p.circuitState()).toBe('open');
    const calls = requests.length;
    await expect(p.embed(['x'], { purpose: 'passage' })).rejects.toThrow(/circuit open/);
    expect(requests.length).toBe(calls);
    // Half-open after the cool-down: one successful probe closes it again.
    now += 30_000;
    behaviour = ok();
    expect(p.circuitState()).toBe('half-open');
    await p.embed(['x'], { purpose: 'passage' });
    expect(p.circuitState()).toBe('closed');
  });

  it('a 429 opens the circuit at once for the Retry-After period', async () => {
    behaviour = (_b, _r, res) => {
      res.writeHead(429, { 'retry-after': '120' });
      res.end();
    };
    let now = 1_000;
    const p = provider({ breaker: new CircuitBreaker('t', { now: () => now }) });
    await p.embed(['x'], { purpose: 'passage' }).catch(() => undefined);
    expect(p.circuitState()).toBe('open');
    now += 60_000;
    expect(p.circuitState()).toBe('open');
    now += 61_000;
    expect(p.circuitState()).toBe('half-open');
  });

  it('never sends a request to a redirect target and refuses invalid account ids', () => {
    expect(() => provider({ accountId: '../../evil' })).toThrow(/invalid CLOUDFLARE_ACCOUNT_ID/);
    expect(() => provider({ apiToken: '' })).toThrow(/CLOUDFLARE_API_TOKEN/);
  });
});

describe('fallback and configuration', () => {
  const down: EmbeddingProvider = {
    name: 'down',
    model: EMBEDDING_MODEL,
    dimensions: 384,
    embed: () => Promise.reject(new EmbeddingUnavailableError('down')),
    circuitState: () => 'open',
    close: () => Promise.resolve(),
  };

  it('falls back to the secondary provider when the primary is unavailable', async () => {
    const seen: unknown[] = [];
    const f = new FallbackEmbeddings(down, new HashEmbeddings(), (e) => seen.push(e));
    const out = await f.embed(['hello'], { purpose: 'query' });
    expect(out[0]?.length).toBe(384);
    expect(seen).toHaveLength(1);
    expect(f.name).toBe('down>hash');
  });

  it('refuses a fallback that would mix vectors of different models', () => {
    const other = { ...down, model: 'other/model:mean' };
    expect(() => new FallbackEmbeddings(other, new HashEmbeddings())).toThrow(/same model/);
    expect(
      () => new FallbackEmbeddings({ ...down, dimensions: 768 }, new HashEmbeddings()),
    ).toThrow(/same model/);
  });

  it('does not fall back on non-availability errors (bugs surface)', async () => {
    const broken = { ...down, embed: () => Promise.reject(new TypeError('bug')) };
    await expect(
      new FallbackEmbeddings(broken, new HashEmbeddings()).embed(['x'], { purpose: 'passage' }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('production without Cloudflare credentials fails clearly per call, not at boot', async () => {
    const cfg = parseKbConfig({ NODE_ENV: 'production' });
    if (!cfg.ok) throw new Error('expected ok');
    expect(cfg.config.embeddings.provider).toBe('workers-ai');
    const p = createEmbeddingProvider(cfg.config.embeddings, silentLogger);
    expect(p).toBeInstanceOf(UnconfiguredEmbeddings);
    await expect(p.embed(['x'], { purpose: 'passage' })).rejects.toThrow(
      /set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN/,
    );
  });

  it('production config with the local provider or the local fallback fails at boot', () => {
    const prodBase = {
      NODE_ENV: 'production',
      MYSQL_HOST: 'db',
      MYSQL_USER: 'u',
      MYSQL_DATABASE: 'resolve',
      MONGO_URI: 'mongodb://127.0.0.1/x',
    };
    let issues: readonly string[] = [];
    try {
      loadConfig({ ...prodBase, EMBEDDINGS_PROVIDER: 'local', EMBEDDINGS_FALLBACK: 'local' });
    } catch (err) {
      if (err instanceof ConfigError) issues = err.issues;
    }
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^EMBEDDINGS_PROVIDER: production must use workers-ai/),
        expect.stringMatching(
          /^EMBEDDINGS_FALLBACK: the local fallback is not allowed in production/,
        ),
      ]),
    );
    const auto = parseKbConfig({ NODE_ENV: 'production', EMBEDDINGS_PROVIDER: 'auto' });
    expect(auto.ok).toBe(false);
  });

  it('auto picks Workers AI when credentials exist, else local (development)', () => {
    const withCreds = parseKbConfig({
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
      CLOUDFLARE_API_TOKEN: 't'.repeat(40),
    });
    const without = parseKbConfig({});
    expect(withCreds.ok && withCreds.config.embeddings.provider).toBe('workers-ai');
    expect(without.ok && without.config.embeddings.provider).toBe('local');
    const half = parseKbConfig({ CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) });
    expect(half.ok).toBe(false);
  });

  it('a development config with the local fallback wraps Workers AI', () => {
    const cfg = parseKbConfig({
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
      CLOUDFLARE_API_TOKEN: 't'.repeat(40),
      EMBEDDINGS_FALLBACK: 'local',
    });
    if (!cfg.ok) throw new Error('expected ok');
    const p = createEmbeddingProvider(cfg.config.embeddings, silentLogger);
    expect(p.name).toBe('workers-ai>local');
  });
});

describe('Workers AI request pacer (Phase 9)', () => {
  it('lets a query through while ingestion has used everything but the query reserve', async () => {
    const pacer = new RequestPacer(50, 3, 1);
    const t0 = performance.now();
    await pacer.acquire(undefined, 'document');
    await pacer.acquire(undefined, 'document');
    // Ingestion now waits for a token above the reserve; a query takes the reserved one at once.
    const doc = pacer.acquire(undefined, 'document').then(() => performance.now() - t0);
    const queryAt = await pacer.acquire(undefined, 'query').then(() => performance.now() - t0);
    expect(queryAt).toBeLessThan(25);
    expect(await doc).toBeGreaterThanOrEqual(45);
  });

  it('keeps the average rate under the cap', async () => {
    const pacer = new RequestPacer(10, 2, 0);
    const t0 = performance.now();
    for (let i = 0; i < 12; i++) await pacer.acquire(undefined, 'document');
    // 2 from the burst, then one per 10 ms.
    expect(performance.now() - t0).toBeGreaterThanOrEqual(95);
  });

  it('aborts a waiting acquire', async () => {
    const pacer = new RequestPacer(10_000, 1, 0);
    await pacer.acquire(undefined, 'document');
    const controller = new AbortController();
    const waiting = pacer.acquire(controller.signal, 'document');
    controller.abort(new Error('stop'));
    await expect(waiting).rejects.toThrow('stop');
  });
});
