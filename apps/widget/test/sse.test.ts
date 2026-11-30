import { describe, expect, it } from 'vitest';
import { createSseParser, type SseFrame } from '../src/sse.js';

function parse(chunks: string[]): SseFrame[] {
  const frames: SseFrame[] = [];
  const push = createSseParser((f) => frames.push(f));
  chunks.forEach(push);
  return frames;
}

describe('event stream parser', () => {
  it('parses events, comments and multi-line data', () => {
    expect(
      parse([
        'retry: 3000\n\n: hb\n\nevent: ready\ndata: {}\n\nevent: message\ndata: a\ndata: b\n\n',
      ]),
    ).toEqual([
      { event: 'ready', data: '{}' },
      { event: 'message', data: 'a\nb' },
    ]);
  });

  it('handles frames split across chunks and CRLF', () => {
    expect(parse(['event: typ', 'ing\r', '\ndata: {"author":"agent"}\r\n', '\r\n'])).toEqual([
      { event: 'typing', data: '{"author":"agent"}' },
    ]);
  });

  it('refuses oversized frames', () => {
    const push = createSseParser(() => undefined);
    expect(() => {
      push(`data: ${'x'.repeat(70_000)}`);
    }).toThrow();
  });
});
