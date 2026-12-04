import { TestBed } from '@angular/core/testing';
import { type SseMessage } from './sse-parser';
import { SSE_FETCH, SseClient, SseHttpError, parseRetryAfter, refusalDelay } from './sse-client';

function streamResponse(
  chunks: string[],
  {
    status = 200,
    contentType = 'text/event-stream',
    keepOpen = false,
    signal,
  }: {
    status?: number;
    contentType?: string;
    keepOpen?: boolean;
    signal?: AbortSignal | null;
  } = {},
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      if (!keepOpen) controller.close();
      signal?.addEventListener('abort', () => {
        controller.error(new DOMException('Aborted', 'AbortError'));
      });
    },
  });
  return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

describe('SseClient (mocked stream)', () => {
  let responses: ((signal?: AbortSignal | null) => Response)[];
  let calls: { url: string; headers: Record<string, string> }[];

  beforeEach(() => {
    responses = [];
    calls = [];
    const fakeFetch = (input: string, init?: RequestInit): Promise<Response> => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: input, headers: { ...headers } });
      const next = responses.shift();
      return next ? Promise.resolve(next(init?.signal)) : new Promise<Response>(() => undefined);
    };
    TestBed.configureTestingModule({
      providers: [{ provide: SSE_FETCH, useValue: fakeFetch }],
    });
  });

  it('emits events, sends the auth header and resumes with Last-Event-ID', async () => {
    responses.push(
      () => streamResponse(['retry: 5\n', 'id: 1\nevent: a\ndata: one\n\n']),
      () => streamResponse(['id: 2\nevent: b\ndata: two\n\n']),
    );
    const client = TestBed.inject(SseClient);
    const conn = client.connect('/api/v1/workspaces/w1/events', {
      headers: () => ({ Authorization: 'Bearer t' }),
      random: () => 1,
    });
    const got: SseMessage[] = [];
    await new Promise<void>((resolve) => {
      const sub = conn.events.subscribe((m) => {
        got.push(m);
        if (got.length === 2) {
          sub.unsubscribe();
          resolve();
        }
      });
    });
    expect(got.map((m) => m.data)).toEqual(['one', 'two']);
    expect(calls[0]?.headers['Authorization']).toBe('Bearer t');
    expect(calls[0]?.headers['Last-Event-ID']).toBeUndefined();
    expect(calls[1]?.headers['Last-Event-ID']).toBe('1');
    expect(conn.state()).toBe('closed');
  });

  it('refreshes on 401 and reconnects, or errors when refresh fails', async () => {
    responses.push(
      () => new Response(null, { status: 401 }),
      () => streamResponse(['data: ok\n\n']),
    );
    const client = TestBed.inject(SseClient);
    let refreshes = 0;
    const conn = client.connect('/s', {
      onUnauthorized: () => {
        refreshes++;
        return Promise.resolve(true);
      },
    });
    const first = await new Promise<SseMessage>((resolve) => {
      const sub = conn.events.subscribe((m) => {
        sub.unsubscribe();
        resolve(m);
      });
    });
    expect(first.data).toBe('ok');
    expect(refreshes).toBe(1);

    responses.push(() => new Response(null, { status: 401 }));
    const failed = await new Promise<unknown>((resolve) => {
      client.connect('/s', { onUnauthorized: () => Promise.resolve(false) }).events.subscribe({
        error: resolve,
      });
    });
    expect(failed instanceof SseHttpError && failed.status === 401).toBeTrue();
  });

  it('completes on HTTP 204 and fails fast on 403', async () => {
    responses.push(() => new Response(null, { status: 204 }));
    const client = TestBed.inject(SseClient);
    await new Promise<void>((resolve) => {
      client.connect('/s').events.subscribe({ complete: resolve });
    });

    responses.push(() => new Response(null, { status: 403 }));
    const err = await new Promise<unknown>((resolve) => {
      client.connect('/s').events.subscribe({ error: resolve });
    });
    expect(err instanceof SseHttpError && err.status === 403).toBeTrue();
  });

  it('stops in the unauthorized state when 401 repeats after a successful refresh', async () => {
    responses.push(
      () => new Response(null, { status: 401 }),
      () => new Response(null, { status: 401 }),
      () => streamResponse(['data: never\n\n']),
    );
    const client = TestBed.inject(SseClient);
    let refreshes = 0;
    const conn = client.connect('/s', {
      onUnauthorized: () => {
        refreshes++;
        return Promise.resolve(true);
      },
    });
    const err = await new Promise<unknown>((resolve) => {
      conn.events.subscribe({ error: resolve });
    });
    expect(err instanceof SseHttpError && err.status === 401).toBeTrue();
    expect(refreshes).toBe(1);
    expect(calls.length).toBe(2);
    expect(conn.state()).toBe('unauthorized');
  });

  it('drops a half-received event when the connection breaks', async () => {
    responses.push(
      () => streamResponse(['retry: 5\nid: 1\ndata: complete\n\n', 'event: stale\ndata: half']),
      () => streamResponse(['data: fresh\n\n']),
    );
    const client = TestBed.inject(SseClient);
    const got: SseMessage[] = [];
    await new Promise<void>((resolve) => {
      const sub = client.connect('/s', { random: () => 1 }).events.subscribe((m) => {
        got.push(m);
        if (got.length === 2) {
          sub.unsubscribe();
          resolve();
        }
      });
    });
    expect(got.map((m) => `${m.event}:${m.data}`)).toEqual(['message:complete', 'message:fresh']);
  });

  it('reconnects when the stream goes silent past the idle timeout', async () => {
    responses.push(
      (signal) => streamResponse(['retry: 5\n: heartbeat\n\n'], { keepOpen: true, signal }),
      () => streamResponse(['data: after-watchdog\n\n']),
    );
    const client = TestBed.inject(SseClient);
    const msg = await new Promise<SseMessage>((resolve) => {
      const sub = client
        .connect('/s', { idleTimeoutMs: 40, random: () => 1 })
        .events.subscribe((m) => {
          sub.unsubscribe();
          resolve(m);
        });
    });
    expect(msg.data).toBe('after-watchdog');
    expect(calls.length).toBe(2);
  });

  it('retries a 200 that is not an event stream', async () => {
    responses.push(
      () => streamResponse(['<!doctype html>'], { contentType: 'text/html' }),
      () => streamResponse(['data: ok\n\n']),
    );
    const client = TestBed.inject(SseClient);
    const msg = await new Promise<SseMessage>((resolve) => {
      const sub = client
        .connect('/s', { baseDelayMs: 5, random: () => 1 })
        .events.subscribe((m) => {
          sub.unsubscribe();
          resolve(m);
        });
    });
    expect(msg.data).toBe('ok');
    expect(calls.length).toBe(2);
  });

  it('shares one connection between subscribers', async () => {
    responses.push(() => streamResponse(['data: one\n\n'], { keepOpen: true }));
    const conn = TestBed.inject(SseClient).connect('/s');
    const a = new Promise<string>((resolve) => {
      conn.events.subscribe((m) => {
        resolve(m.data);
      });
    });
    const b = new Promise<string>((resolve) => {
      conn.events.subscribe((m) => {
        resolve(m.data);
      });
    });
    expect(await Promise.all([a, b])).toEqual(['one', 'one']);
    expect(calls.length).toBe(1);
  });
  it('reconnect() drops a stalled connection at once and resumes with Last-Event-ID', async () => {
    responses.push(
      (signal) => streamResponse(['id: 7\nevent: a\ndata: one\n\n'], { keepOpen: true, signal }),
      () => streamResponse(['id: 8\nevent: b\ndata: two\n\n'], { keepOpen: true }),
    );
    const conn = TestBed.inject(SseClient).connect('/e', { random: () => 1 });
    const got: string[] = [];
    const sub = conn.events.subscribe((m) => got.push(m.data));
    for (let i = 0; i < 100 && got.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
    conn.reconnect();
    for (let i = 0; i < 100 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(got).toEqual(['one', 'two']);
    expect(calls.length).toBe(2);
    expect(calls[1]?.headers['Last-Event-ID']).toBe('7');
    // The aborted first connection does not schedule a third one.
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(2);
    sub.unsubscribe();
  });
  it('a refusal (503 + Retry-After) is throttled: it waits as asked, then connects', async () => {
    responses.push(
      () => new Response(null, { status: 503, headers: { 'Retry-After': '0' } }),
      () => streamResponse(['data: ok\n\n'], { keepOpen: true }),
    );
    const conn = TestBed.inject(SseClient).connect('/s', { baseDelayMs: 40, random: () => 1 });
    const got: string[] = [];
    const states = new Set<string>();
    const sub = conn.events.subscribe((m) => got.push(m.data));
    for (let i = 0; i < 400 && got.length < 1; i++) {
      states.add(conn.state());
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(states.has('throttled')).toBeTrue();
    expect(calls.length).toBe(2);
    expect(got).toEqual(['ok']);
    expect(conn.state()).toBe('open');
    sub.unsubscribe();
  });

  it('honours Retry-After and backs off on repeated refusals, capped', () => {
    const opts = { baseMs: 3_000, maxMs: 120_000, random: () => 0 };
    expect(parseRetryAfter('10')).toBe(10_000);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter(new Date(61_000).toUTCString(), 1_000)).toBe(60_000);
    // Never sooner than asked, even with the lowest jitter...
    expect(refusalDelay(1, 10_000, opts)).toBe(10_000);
    // ...doubling per refusal (jitter in [0.5, 1))...
    expect(refusalDelay(3, 10_000, { ...opts, random: () => 1 })).toBe(40_000);
    expect(refusalDelay(3, 10_000, opts)).toBe(20_000);
    // ...and capped, so six refused tabs settle at well under the reconnect limit.
    expect(refusalDelay(12, 10_000, { ...opts, random: () => 1 })).toBe(120_000);
    expect(refusalDelay(1, null, opts)).toBe(1_500);
  });

  it('suspend() releases the connection; resume() reconnects with Last-Event-ID', async () => {
    responses.push(
      (signal) => streamResponse(['id: 9\nevent: a\ndata: one\n\n'], { keepOpen: true, signal }),
      () => streamResponse(['id: 10\nevent: b\ndata: two\n\n'], { keepOpen: true }),
    );
    const conn = TestBed.inject(SseClient).connect('/e', { random: () => 1 });
    const got: string[] = [];
    const sub = conn.events.subscribe((m) => got.push(m.data));
    for (let i = 0; i < 100 && got.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
    conn.suspend();
    expect(conn.state()).toBe('suspended');
    await new Promise((r) => setTimeout(r, 50));
    // Nothing reconnects while suspended.
    expect(calls.length).toBe(1);
    conn.resume();
    for (let i = 0; i < 100 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(got).toEqual(['one', 'two']);
    expect(calls[1]?.headers['Last-Event-ID']).toBe('9');
    expect(conn.state()).toBe('open');
    sub.unsubscribe();
  });
});
