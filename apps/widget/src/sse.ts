/*
 * Minimal text/event-stream parser for the fetch-based stream (EventSource cannot send the
 * visitor token in a header). Handles CRLF/LF, multi-line data, comments and chunk splits.
 */

export interface SseFrame {
  event: string;
  data: string;
}

/** A frame larger than this is a protocol error (the server's frames are tiny). */
export const MAX_FRAME_CHARS = 64 * 1024;

export function createSseParser(onFrame: (frame: SseFrame) => void): (chunk: string) => void {
  let buffer = '';
  let event = '';
  let data: string[] = [];
  const dispatch = () => {
    if (data.length > 0) onFrame({ event: event || 'message', data: data.join('\n') });
    event = '';
    data = [];
  };
  return (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_FRAME_CHARS) throw new Error('event stream frame too large');
    let nl: number;
    while ((nl = buffer.search(/\r\n|\r|\n/)) >= 0) {
      const line = buffer.slice(0, nl);
      const sepLen = buffer.startsWith('\r\n', nl) ? 2 : 1;
      // A lone CR at the end of a chunk may be the first half of CRLF: wait for more input.
      if (buffer.charAt(nl) === '\r' && nl + 1 === buffer.length) break;
      buffer = buffer.slice(nl + sepLen);
      if (line === '') {
        dispatch();
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
  };
}
