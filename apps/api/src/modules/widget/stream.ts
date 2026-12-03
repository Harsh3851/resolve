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
 * reconnect the client catches up from its last message id. A stream opens only once the visitor
 * has a conversation (before that the widget needs no live updates). Caps: per visitor, per
 * client prefix, a per-workspace fair share of the instance and per instance (503 beyond), heartbeats every 25 s re-check that the
 * session is still valid (key rotated, widget disabled, origin removed) and streams end when the
 * visitor token expires.
 */

export interface WidgetStreamLimits {
  perVisitor: number;
  /** One workspace's fair share of the instance (review M2). */
  perWorkspace: number;
  /** Per client prefix (IPv6 /64, IPv4 /32). */
  perPrefix: number;
  /** Per owner account across all its workspaces (final check FC7-M3). */
  perAccount: number;
  /**
   * Above this share of the instance cap, each account may hold at most an equal share of the
   * instance among the accounts holding streams (global per-tenant fair share).
   */
  pressureShare: number;
  perInstance: number;
  heartbeatMs: number;
  /** Bytes queued for a client that stopped reading before it is cut off. */
  maxBufferedBytes: number;
}

export const DEFAULT_WIDGET_STREAM_LIMITS: WidgetStreamLimits = {
  perVisitor: 2,
  perWorkspace: 100,
  perPrefix: 20,
  perAccount: 200,
  pressureShare: 0.8,
  perInstance: 1_000,
  heartbeatMs: 25_000,
  maxBufferedBytes: 256 * 1024,
};

export type StreamRefusal =
  'visitor' | 'prefix' | 'workspace' | 'account' | 'fair_share' | 'instance' | 'draining';

interface StreamInit {
  workspaceId: string;
  visitorId: string;
  /** Client prefix bucket (counted per instance, review M2). */
  prefix: string;
  /** Owner account of the workspace (FC7-M3). */
  account: string;
  /** The visitor's conversation: a stream opens only once one exists (review M2). */
  ticketId: string;
  res: ServerResponse;
  expiresAt: number;
  /** Re-checks the session on heartbeats; false ends the stream. */
  stillValid: () => Promise<boolean>;
}

export class VisitorStream {
  readonly ticketId: string;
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
  private readonly byPrefix = new Map<string, number>();
  private readonly byAccount = new Map<string, number>();
  private total = 0;
  private draining = false;
  private heartbeat: NodeJS.Timeout | undefined;
  private readonly log: Logger;

  constructor(
    private readonly limits: WidgetStreamLimits,
    logger: Logger,
  ) {
    this.log = logger.child({ component: 'widget-sse' });
  }

  get size(): number {
    return this.total;
  }

  canOpen(
    workspaceId: string,
    visitorId: string,
    prefix: string,
    account: string,
  ): StreamRefusal | null {
    const l = this.limits;
    if (this.draining) return 'draining';
    if (this.total >= l.perInstance) return 'instance';
    if ((this.byWorkspace.get(workspaceId)?.size ?? 0) >= l.perWorkspace) return 'workspace';
    const held = this.byAccount.get(account) ?? 0;
    if (held >= l.perAccount) return 'account';
    if (this.total >= l.perInstance * l.pressureShare) {
      const accounts = this.byAccount.size + (held === 0 ? 1 : 0);
      if (held >= Math.ceil(l.perInstance / Math.max(1, accounts))) return 'fair_share';
    }
    if ((this.byPrefix.get(prefix) ?? 0) >= l.perPrefix) return 'prefix';
    if ((this.byVisitor.get(visitorId)?.size ?? 0) >= l.perVisitor) return 'visitor';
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
    this.byPrefix.set(init.prefix, (this.byPrefix.get(init.prefix) ?? 0) + 1);
    this.byAccount.set(init.account, (this.byAccount.get(init.account) ?? 0) + 1);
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
    if (v?.delete(s)) {
      if (v.size === 0) this.byVisitor.delete(s.init.visitorId);
      const n = (this.byPrefix.get(s.init.prefix) ?? 1) - 1;
      if (n <= 0) this.byPrefix.delete(s.init.prefix);
      else this.byPrefix.set(s.init.prefix, n);
      const a = (this.byAccount.get(s.init.account) ?? 1) - 1;
      if (a <= 0) this.byAccount.delete(s.init.account);
      else this.byAccount.set(s.init.account, a);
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
        // AI answers and fixed system lines (no author) are labelled as such (ADR-0019).
        const m = d.message;
        const frame = {
          id: m.id,
          author:
            m.direction !== 'out'
              ? 'visitor'
              : m.authorType === 'ai'
                ? 'ai'
                : m.authorType === 'system' && m.authorId === null
                  ? 'system'
                  : 'agent',
          createdAt: m.createdAt,
        };
        for (const s of set) if (s.ticketId === d.ticketId) s.send('message', frame);
        return;
      }
      case 'ticket.updated': {
        const d = e.data as SseEventData<'ticket.updated'>;
        if (!d.changes.includes('status') && !d.changes.includes('aiChat')) return;
        const held = d.ticket.aiChat?.state;
        const mode = held === 'ai_active' || held === 'ai_resolved' ? 'ai' : 'human';
        for (const s of set) {
          if (s.ticketId === d.ticket.id) {
            s.send('conversation', { status: d.ticket.status, mode });
          }
        }
        return;
      }
      case 'ticket.merged': {
        const d = e.data as SseEventData<'ticket.merged'>;
        for (const s of [...set]) {
          if (s.ticketId && d.sourceIds.includes(s.ticketId)) {
            s.send('conversation', { status: 'closed', mode: 'human' });
            s.close('merged');
          }
        }
        return;
      }
      case 'conversation.typing': {
        const d = e.data as SseEventData<'conversation.typing'>;
        if (d.author === 'visitor') return;
        const author = d.author;
        for (const s of set) if (s.ticketId === d.ticketId) s.send('typing', { author });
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
