import { TestBed } from '@angular/core/testing';
import { SSE_FETCH } from './sse-client';
import { SessionTokens } from '../auth/session-tokens';
import { makeTicket } from '../../features/tickets/data/fixtures.spec';
import { type LiveEvent, WorkspaceEvents, parseFrame } from './workspace-events';

const WS = '01JDQZ0000000000000000000W';

function frame(type: string, data: unknown, seq = 1): string {
  const envelope = {
    seq,
    type,
    data,
    actor: { type: 'user', id: null },
    createdAt: '2026-11-30T10:00:00.000Z',
  };
  return `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

/** A fetch whose body the test writes to, one response per call. */
function streamingFetch() {
  const calls: {
    url: string;
    headers: Record<string, string>;
    signal: AbortSignal | null;
    push: (s: string) => void;
    end: () => void;
  }[] = [];
  const fn = ((url: string, init: RequestInit) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
    });
    const enc = new TextEncoder();
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      signal: init.signal ?? null,
      push: (s) => {
        controller.enqueue(enc.encode(s));
      },
      end: () => {
        controller.close();
      },
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('parseFrame', () => {
  it('parses a typed domain event', () => {
    const ticket = makeTicket();
    const raw = frame('ticket.created', { ticket }, 7);
    const data = /data: (.*)\n/.exec(raw)?.[1] ?? '';
    const event = parseFrame({ id: '7', event: 'ticket.created', data });
    expect(event).toEqual(
      jasmine.objectContaining({ kind: 'event', type: 'ticket.created', seq: 7 }),
    );
  });

  it('drops malformed, mismatched and unknown frames', () => {
    expect(parseFrame({ id: '1', event: 'ticket.created', data: '{not json' })).toBeNull();
    expect(
      parseFrame({
        id: '1',
        event: 'ticket.created',
        data: JSON.stringify({
          seq: 1,
          type: 'ticket.updated',
          data: {},
          actor: {},
          createdAt: '',
        }),
      }),
    ).toBeNull();
    expect(parseFrame({ id: '1', event: 'something.else', data: '{}' })).toBeNull();
    expect(parseFrame({ id: null, event: 'reset', data: '{}' })).toEqual({ kind: 'reset' });
  });
});

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
};

describe('WorkspaceEvents', () => {
  it('shares one bearer-authenticated stream and emits parsed events', async () => {
    const stream = streamingFetch();
    TestBed.configureTestingModule({
      providers: [
        { provide: SSE_FETCH, useValue: stream.fn },
        { provide: SessionTokens, useValue: { token: 'tok-1' } },
      ],
    });
    const live = TestBed.inject(WorkspaceEvents);
    const a: LiveEvent[] = [];
    const b: LiveEvent[] = [];
    const subA = live.events(WS).subscribe((e) => a.push(e));
    const subB = live.events(WS).subscribe((e) => b.push(e));
    await until(() => live.state() === 'live');
    expect(stream.calls.length).toBe(1);
    expect(stream.calls[0]?.headers['Authorization']).toBe('Bearer tok-1');

    stream.calls[0]?.push(frame('ticket.created', { ticket: makeTicket() }, 3));
    stream.calls[0]?.push('id: 4\nevent: ticket.created\ndata: {broken\n\n');
    await until(() => a.length > 0 && b.length > 0);
    expect(a.map((e) => e.kind === 'event' && e.type)).toEqual(['ticket.created']);
    expect(b.length).toBe(1);

    // A restart (after the stream stopped) tells subscribers to refetch.
    live.restart();
    await until(() => a.length > 1);
    expect(a[1]).toEqual({ kind: 'reset' });
    expect(stream.calls.length).toBe(2);
    subA.unsubscribe();
    subB.unsubscribe();
  });

  it('activate holds one stream for the active workspace and retires it on a switch or sign-out', async () => {
    const stream = streamingFetch();
    TestBed.configureTestingModule({
      providers: [
        { provide: SSE_FETCH, useValue: stream.fn },
        { provide: SessionTokens, useValue: { token: 'tok-1' } },
      ],
    });
    const live = TestBed.inject(WorkspaceEvents);
    const OTHER = '01JDQZ0000000000000000000X';
    live.activate(WS);
    live.activate(WS); // idempotent
    await until(() => live.state() === 'live');
    expect(stream.calls.length).toBe(1);
    expect(stream.calls[0]?.url).toContain(WS);

    // A page joins the held stream instead of opening its own.
    const seen: LiveEvent[] = [];
    let completed = false;
    const sub = live.events(WS).subscribe({
      next: (e) => seen.push(e),
      complete: () => (completed = true),
    });
    expect(stream.calls.length).toBe(1);
    stream.calls[0]?.push(frame('ticket.created', { ticket: makeTicket() }, 5));
    await until(() => seen.length > 0);

    // Switching closes the old connection at once (no linger) and opens the new one.
    live.activate(OTHER);
    await until(() => stream.calls.length === 2 && live.state() === 'live');
    expect(stream.calls[0]?.signal?.aborted).toBeTrue();
    expect(completed).toBeTrue();
    expect(stream.calls[1]?.url).toContain(OTHER);
    sub.unsubscribe();

    // Signing out closes it and reports idle; nothing reconnects.
    live.activate(null);
    await until(() => stream.calls[1]?.signal?.aborted === true);
    expect(live.state()).toBe('idle');
    await new Promise((r) => setTimeout(r, 30));
    expect(stream.calls.length).toBe(2);
  });

  it('a late subscriber of a retired stream completes instead of reopening it', async () => {
    const stream = streamingFetch();
    TestBed.configureTestingModule({
      providers: [
        { provide: SSE_FETCH, useValue: stream.fn },
        { provide: SessionTokens, useValue: { token: 'tok-1' } },
      ],
    });
    const live = TestBed.inject(WorkspaceEvents);
    const old = live.events(WS);
    live.activate('01JDQZ0000000000000000000X');
    await until(() => stream.calls.length === 1);
    let completed = false;
    old.subscribe({ complete: () => (completed = true) });
    await new Promise((r) => setTimeout(r, 30));
    expect(completed).toBeTrue();
    expect(stream.calls.length).toBe(1);
    live.activate(null);
  });
});
