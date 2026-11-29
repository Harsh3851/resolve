/** One dispatched Server-Sent Event (WHATWG HTML "event stream interpretation"). */
export interface SseMessage {
  readonly id: string | null;
  readonly event: string;
  readonly data: string;
}

/**
 * Incremental `text/event-stream` parser. Feed decoded text chunks in arrival order; complete
 * events are returned as they finish. Handles CRLF / LF / CR line endings split across
 * chunks, multi-line `data`, comments (heartbeats), `id` persistence and `retry`.
 */
export class SseParser {
  private buffer = '';
  private pendingCr = false;
  private data: string[] = [];
  private eventType = '';
  private hasData = false;

  /** Last event id seen (sent back as `Last-Event-ID` on reconnect). */
  lastEventId: string | null = null;
  /** Reconnection delay requested by the server via `retry:`, in ms. */
  retryMs: number | null = null;

  /**
   * Called before each reconnect. Per the WHATWG spec only the last event id and the retry
   * delay survive a dropped connection; a half-received event must not merge into the next.
   */
  resetForReconnect(): void {
    this.buffer = '';
    this.pendingCr = false;
    this.data = [];
    this.eventType = '';
    this.hasData = false;
  }

  feed(chunk: string): SseMessage[] {
    const out: SseMessage[] = [];
    let text = chunk;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (text.startsWith('\n')) text = text.slice(1);
    }
    this.buffer += text;

    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== '\n' && ch !== '\r') continue;
      const line = this.buffer.slice(start, i);
      if (ch === '\r') {
        if (i + 1 === this.buffer.length) this.pendingCr = true;
        else if (this.buffer[i + 1] === '\n') i++;
      }
      start = i + 1;
      const msg = this.processLine(line);
      if (msg) out.push(msg);
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  private processLine(line: string): SseMessage | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null; // comment / heartbeat

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'event':
        this.eventType = value;
        break;
      case 'data':
        this.data.push(value);
        this.hasData = true;
        break;
      case 'id':
        if (!value.includes('\u0000')) this.lastEventId = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.retryMs = Number(value);
        break;
      default:
        break; // unknown fields are ignored per spec
    }
    return null;
  }

  private dispatch(): SseMessage | null {
    const hadData = this.hasData;
    const msg: SseMessage = {
      id: this.lastEventId,
      event: this.eventType || 'message',
      data: this.data.join('\n'),
    };
    this.data = [];
    this.eventType = '';
    this.hasData = false;
    return hadData ? msg : null;
  }
}
