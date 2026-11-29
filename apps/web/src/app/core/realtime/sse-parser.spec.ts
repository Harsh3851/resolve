import { SseParser } from './sse-parser';

describe('SseParser', () => {
  it('dispatches events with id, type and multi-line data', () => {
    const p = new SseParser();
    const out = p.feed('id: 7\nevent: ticket.created\ndata: {"a":1}\ndata: {"b":2}\n\n');
    expect(out).toEqual([{ id: '7', event: 'ticket.created', data: '{"a":1}\n{"b":2}' }]);
    expect(p.lastEventId).toBe('7');
  });

  it('defaults the event type to "message" and ignores comments', () => {
    const p = new SseParser();
    expect(p.feed(': heartbeat\n\ndata: hi\n\n')).toEqual([
      { id: null, event: 'message', data: 'hi' },
    ]);
  });

  it('handles events and CRLF line endings split across chunks', () => {
    const p = new SseParser();
    expect(p.feed('data: par')).toEqual([]);
    expect(p.feed('t one\r')).toEqual([]);
    expect(p.feed('\n\r\n')).toEqual([{ id: null, event: 'message', data: 'part one' }]);
  });

  it('reads retry, keeps the last id across events and skips events without data', () => {
    const p = new SseParser();
    expect(p.feed('retry: 1500\nid: 3\n\n')).toEqual([]);
    expect(p.retryMs).toBe(1500);
    expect(p.feed('data: x\n\n')).toEqual([{ id: '3', event: 'message', data: 'x' }]);
    p.feed('retry: soon\n\n');
    expect(p.retryMs).toBe(1500);
  });

  it('resetForReconnect discards partial input but keeps id and retry', () => {
    const p = new SseParser();
    p.feed('retry: 900\nid: 4\n\nevent: x\ndata: par');
    p.resetForReconnect();
    expect(p.feed('tial\n\n')).toEqual([]);
    expect(p.feed('data: new\n\n')).toEqual([{ id: '4', event: 'message', data: 'new' }]);
    expect(p.retryMs).toBe(900);
  });
});
