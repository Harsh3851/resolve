import type { ServerResponse } from 'node:http';
import type { SseEventData } from '@resolve/shared';
import type { Logger } from 'pino';
import type { EventDoc } from '../../infra/mongo/outbox.js';

/*
 * Visitor streams of the chat widget (Phase 7). Each instance keeps its local visitor streams and
 * receives every committed event from the ticketing change stream (tap). A stream only ever sees
 * its own conversation: public messages (customer and replies, never internal notes, by
 * direction), status changes, merges and agent typing. Frames are notifications; the widget
 * fetches the message bodies with its visitor token, so the stream needs no replay: after a
 * reconnect the client catches up from its last message id. Caps mirror the dashboard SSE limits
 * (per visitor, per workspace, per instance; 503 beyond), heartbeats every 25 s re-check that the
 * session is still valid (key rotated, widget disabled, origin removed) and streams end when the
 * visitor token expires.
 */

export interface WidgetStreamLimits {
  perVisitor: number;
  perWorkspace: number;
  perInstance: number;
  heartbeatMs: number;
  /** Bytes queued for a client that stopped reading before it is cut off. */
  maxBufferedBytes: number;
}

export const DEFAULT_WIDGET_STREAM_LIMITS: WidgetStreamLimits = {
  perVisitor: 2,
  perWorkspace: 500,
  perInstance: 1_000,
  heartbeatMs: 25_000,
  maxBufferedBytes: 256 * 1024,
};

export type StreamRefusal = 'visitor' | 'workspace' | 'instance' | 'draining';

interface StreamInit {
  workspaceId: string;
  visitorId: string;
  ticketId: string | null;
  res: ServerResponse;
  expiresAt: number;
  /** Re-checks the session on heartbeats; false ends the stream. */
  stillValid: () => Promise<boolean>;
}

export class VisitorStream {
  ticketId: string | null;
  private closed = false;
  private bufferedBytes = 0;
  private blocked = false;
  private readonly expiry: NodeJS.Timeout;

  constructor(
    readonly init: StreamInit,
    private readonly hub: WidgetStreams,
    private readonly maxBufferedBytes: number,
  ) {
    this.ticketId = init.ticketId;
    this.expiry = setTimeout(
      () => {
        this.close('token_expired');
      },
      Math.max(0, init.expiresAt - Date.now()),
    );
    this.expiry.unref();
    init.res.on('drain', () => {
      this.blocked = false;
      this.bufferedBytes = 0;
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  write(frame: string): void {
    if (this.closed) return;
    if (this.blocked) {
      this.bufferedBytes += Buffer.byteLength(frame);
      if (this.bufferedBytes > this.maxBufferedBytes) {
        this.close('slow_consumer');
        return;
      }
    }
    if (!this.init.res.write(frame)) this.blocked = true;
  }

  send(event: string, data: unknown): void {
    this.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.expiry);
    this.hub.remove(this);
    const res = this.init.res;
    if (this.blocked) {
      res.destroy();
      return;
    }
    try {
      if (reason !== 'client' && !res.writableEnded) res.write(`: closing ${reason}\n\n`);
      res.end();
    } catch {
      res.destroy();
    }
  }
}

export class WidgetStreams {
  private readonly byWorkspace = new Map<string, Set<VisitorStream>>();
  private readonly byVisitor = new Map<string, Set<VisitorStream>>();
  private total = 0;
  private draining = false;
  private heartbeat: NodeJS.Timeout | undefined;
  private readonly log: Logger;

  constructor(
    private readonly limits: WidgetStreamLimits,
    logger: Logger,
    /** Resolves the conversation a visitor opened since its stream started (cross-instance). */
    private readonly ticketOf: (workspaceId: string, visitorId: string) => Promise<string | null>,
  ) {
    this.log = logger.child({ component: 'widget-sse' });
  }

  get size(): number {
    return this.total;
  }

  canOpen(workspaceId: string, visitorId: string): StreamRefusal | null {
    if (this.draining) return 'draining';
    if (this.total >= this.limits.perInstance) return 'instance';
    if ((this.byWorkspace.get(workspaceId)?.size ?? 0) >= this.limits.perWorkspace) {
      return 'workspace';
    }
    if ((this.byVisitor.get(visitorId)?.size ?? 0) >= this.limits.perVisitor) return 'visitor';
    return null;
  }

  register(init: StreamInit): VisitorStream {
    const s = new VisitorStream(init, this, this.limits.maxBufferedBytes);
    let ws = this.byWorkspace.get(init.workspaceId);
    if (!ws) this.byWorkspace.set(init.workspaceId, (ws = new Set()));
    ws.add(s);
    let v = this.byVisitor.get(init.visitorId);
    if (!v) this.byVisitor.set(init.visitorId, (v = new Set()));
    v.add(s);
    this.total++;
    return s;
  }

  remove(s: VisitorStream): void {
    const ws = this.byWorkspace.get(s.init.workspaceId);
    if (ws?.delete(s)) {
      this.total--;
      if (ws.size === 0) this.byWorkspace.delete(s.init.workspaceId);
    }
    const v = this.byVisitor.get(s.init.visitorId);
    if (v?.delete(s) && v.size === 0) this.byVisitor.delete(s.init.visitorId);
  }

  /** The conversation was opened by a request on this instance: bind the visitor's streams now. */
  bindTicket(visitorId: string, ticketId: string): void {
    for (const s of this.byVisitor.get(visitorId) ?? []) {
      if (!s.ticketId) {
        s.ticketId = ticketId;
        s.send('conversation', { status: 'open' });
      }
    }
  }

  /** Fan-out of one committed event to the streams of its conversation. */
  dispatch(e: EventDoc): void {
    const set = this.byWorkspace.get(e.workspaceId);
    if (!set) return;
    switch (e.type) {
      case 'message.created': {
        const d = e.data as SseEventData<'message.created'>;
        // Internal notes never reach a visitor (direction filter).
        if (d.message.direction === 'internal') return;
        const frame = {
          id: d.message.id,
          author: d.message.direction === 'out' ? 'agent' : 'visitor',
          createdAt: d.message.createdAt,
        };
        for (const s of set) if (s.ticketId === d.ticketId) s.send('message', frame);
        return;
      }
      case 'ticket.updated': {
        const d = e.data as SseEventData<'ticket.updated'>;
        if (!d.changes.includes('status')) return;
        for (const s of set) {
          if (s.ticketId === d.ticket.id) s.send('conversation', { status: d.ticket.status });
        }
        return;
      }
      case 'ticket.merged': {
        const d = e.data as SseEventData<'ticket.merged'>;
        for (const s of [...set]) {
          if (s.ticketId && d.sourceIds.includes(s.ticketId)) {
            s.send('conversation', { status: 'closed' });
            s.close('merged');
          }
        }
        return;
      }
      case 'conversation.typing': {
        const d = e.data as SseEventData<'conversation.typing'>;
        if (d.author !== 'agent') return;
        for (const s of set) if (s.ticketId === d.ticketId) s.send('typing', { author: 'agent' });
        return;
      }
      case 'ticket.created': {
        // A visitor of this instance may have opened its conversation through another instance.
        const unbound = [...set].filter((s) => !s.ticketId);
        for (const s of unbound) {
          this.ticketOf(s.init.workspaceId, s.init.visitorId)
            .then((ticketId) => {
              if (ticketId && !s.ticketId && !s.isClosed) {
                s.ticketId = ticketId;
                s.send('conversation', { status: 'open' });
              }
            })
            .catch((err: unknown) => {
              this.log.warn({ err }, 'widget stream could not bind its conversation');
            });
        }
        return;
      }
      default:
        return;
    }
  }

  start(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const set of this.byWorkspace.values()) {
        for (const s of [...set]) {
          s.write(': hb\n\n');
          s.init
            .stillValid()
            .then((ok) => {
              if (!ok) s.close('revoked');
            })
            .catch(() => {
              s.close('revoked');
            });
        }
      }
    }, this.limits.heartbeatMs);
    this.heartbeat.unref();
  }

  closeAll(reason: string): void {
    for (const set of [...this.byWorkspace.values()]) for (const s of [...set]) s.close(reason);
  }

  beginDrain(): void {
    this.draining = true;
    this.closeAll('shutdown');
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.closeAll('shutdown');
  }
}
