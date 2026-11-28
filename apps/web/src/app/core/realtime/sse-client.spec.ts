import { TestBed } from '@angular/core/testing';
import { type SseMessage } from './sse-parser';
import { SSE_FETCH, SseClient, SseHttpError } from './sse-client';

function streamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('SseClient (mocked stream)', () => {
  let responses: (() => Response)[];
  let calls: { url: string; headers: Record<string, string> }[];

  beforeEach(() => {
    responses = [];
    calls = [];
    const fakeFetch = (input: string, init?: RequestInit): Promise<Response> => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: input, headers: { ...headers } });
      const next = responses.shift();
      return next ? Promise.resolve(next()) : new Promise<Response>(() => undefined);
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
});
