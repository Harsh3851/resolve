import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import {
  hasPermission,
  SSE_EVENT_PERMISSIONS,
  SSE_RECIPIENT_EVENT_TYPES,
  type Role,
  type SseActor,
} from '@resolve/shared';
import type { Logger } from 'pino';
import type { EventDoc } from '../../infra/mongo/outbox.js';
import type { SystemEvent } from '../../infra/mongo/system-events.js';
import { projectForRecipient } from './recipient-events.js';

/*
 * Per-instance SSE fan-out (ADR-0008). Events arrive from the instance's single change stream on
 * `events` and are written to the local subscribers of that workspace, filtered per event by the
 * subscriber's current role. Slow consumers are cut off (bounded buffer) instead of growing
 * memory; they reconnect and replay from `events` with Last-Event-ID.
 */

export interface HubLimits {
  perUser: number;
  perWorkspace: number;
  perInstance: number;
  heartbeatMs: number;
  /** Bytes queued for a client whose socket is not draining before it is disconnected. */
  maxBufferedBytes?: number;
  /** Live events held while a new subscriber is still replaying history. */
  maxReplayBuffer?: number;
  /** Replays running at once per instance; further reconnects wait their turn. */
  maxConcurrentReplays?: number;
  /** Reconnects that may wait for a replay slot; beyond it they get 503 (re-review RM3). */
  maxReplayQueue?: number;
  /** How long a reconnect waits for a replay slot before 503 (default 10 s). */
  replaySlotTimeoutMs?: number;
}

export type OpenRefusal = 'user' | 'workspace' | 'instance' | 'draining';

export interface SubscriberInit {
  workspaceId: string;
  userId: string;
  sessionId: string;
  role: Role;
  res: ServerResponse;
  /** Epoch ms when the access token expires; the stream ends then (client reconnects). */
  expiresAt: number;
}

export type CloseReason =
  'client' | 'token_expired' | 'revoked' | 'slow_consumer' | 'stream_gap' | 'shutdown';

export function eventFrame(id: number, type: string, data: unknown): string {
  return `id: ${String(id)}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export class Subscriber {
  readonly id = randomUUID();
  /** Highest seq already handled for this client (sent, or filtered out by permission). */
  lastSeq = 0;
  private replayBuffer: EventDoc[] | null = [];
  /** Off-log frames that arrived during replay (sent by goLive). */
  private heldFrames: string[] = [];
  private pending: string[] = [];
  private pendingBytes = 0;
  private blocked = false;
  private closed = false;
  private expiry: NodeJS.Timeout | undefined;
  /** Pending `drained()` waiters; close() resolves them (re-review RM3). */
  private readonly drainWaiters = new Set<() => void>();

  constructor(
    readonly init: SubscriberInit,
    public role: Role,
    private readonly hub: RealtimeHub,
    private readonly maxBufferedBytes: number,
    private readonly maxReplayBuffer: number,
  ) {
    const ms = Math.max(0, init.expiresAt - Date.now());
    this.expiry = setTimeout(() => {
      this.close('token_expired');
    }, ms);
    this.expiry.unref();
    init.res.on('drain', () => {
      this.flushPending();
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get workspaceId(): string {
    return this.init.workspaceId;
  }

  get userId(): string {
    return this.init.userId;
  }

  /** Raw write with backpressure: frames queue while the socket is full; overflow disconnects. */
  write(frame: string): void {
    if (this.closed) return;
    if (this.blocked) {
      this.pending.push(frame);
      this.pendingBytes += Buffer.byteLength(frame);
      if (this.pendingBytes > this.maxBufferedBytes) this.close('slow_consumer');
      return;
    }
    if (!this.init.res.write(frame)) this.blocked = true;
  }

  private flushPending(): void {
    this.blocked = false;
    while (this.pending.length > 0 && !this.blocked && !this.closed) {
      const frame = this.pending.shift() ?? '';
      this.pendingBytes -= Buffer.byteLength(frame);
      if (!this.init.res.write(frame)) this.blocked = true;
    }
  }

  /** Live event from the change stream (buffered until replay has finished). */
  offer(event: EventDoc): void {
    if (this.closed) return;
    if (this.replayBuffer) {
      this.replayBuffer.push(event);
      if (this.replayBuffer.length > this.maxReplayBuffer) this.close('slow_consumer');
      return;
    }
    this.deliver(event);
  }

  /** True while the socket is not accepting writes (replay waits for `drained()`). */
  get isBlocked(): boolean {
    return this.blocked;
  }

  /**
   * Resolves when the socket drains, the stream closes (also by close(), which a socket whose
   * client stopped reading never signals with 'close', re-review RM3), or after `timeoutMs`.
   * Returns false on timeout.
   */
  drained(timeoutMs = 30_000): Promise<boolean> {
    if (!this.blocked || this.closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        this.init.res.off('drain', done);
        this.init.res.off('close', done);
        this.drainWaiters.delete(done);
        resolve(ok);
      };
      const done = () => {
        finish(true);
      };
      const timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);
      timer.unref();
      this.init.res.on('drain', done);
      this.init.res.on('close', done);
      this.drainWaiters.add(done);
    });
  }

  /**
   * Sends an event once, in seq order, if the subscriber's role may see it; returns bytes sent.
   * Events addressed to members (ADR-0024) go only to their recipients, each with its own part.
   */
  deliver(event: EventDoc): number {
    if (this.closed || event.seq <= this.lastSeq) return 0;
    this.lastSeq = event.seq;
    const permission = SSE_EVENT_PERMISSIONS[event.type];
    if (!hasPermission(this.role, permission)) return 0;
    let data = event.data;
    if (SSE_RECIPIENT_EVENT_TYPES.has(event.type)) {
      data = projectForRecipient(event.type, event.data, this.userId);
      if (data === null) return 0;
    }
    const frame = eventFrame(event.seq, event.type, {
      seq: event.seq,
      type: event.type,
      data,
      actor: event.actor,
      createdAt: new Date(event.createdAt).toISOString(),
    });
    this.write(frame);
    return Buffer.byteLength(frame);
  }

  /**
   * An off-log frame (ADR-0024 read receipts): no `id:` line, so Last-Event-ID is untouched and
   * it is never replayed; envelope seq 0. Held (a few at most) while replay runs and sent once
   * live; skipped when the role may not read the type.
   */
  sendUnsequenced(type: 'notification.read', data: unknown, actor: SseActor): void {
    if (this.closed) return;
    if (!hasPermission(this.role, SSE_EVENT_PERMISSIONS[type])) return;
    const envelope = { seq: 0, type, data, actor, createdAt: new Date().toISOString() };
    const frame = `event: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
    if (this.replayBuffer) {
      // The client reconciles its feed after reconnecting, so dropping beyond this is safe.
      if (this.heldFrames.length < 20) this.heldFrames.push(frame);
      return;
    }
    this.write(frame);
  }

  /** Ends replay mode: buffered live events newer than the replayed history are sent in order. */
  goLive(): void {
    const buffered = this.replayBuffer ?? [];
    this.replayBuffer = null;
    for (const e of buffered.sort((a, b) => a.seq - b.seq)) this.deliver(e);
    const held = this.heldFrames;
    this.heldFrames = [];
    for (const frame of held) this.write(frame);
  }

  close(reason: CloseReason): void {
    if (this.closed) return;
    this.closed = true;
    if (this.expiry) clearTimeout(this.expiry);
    this.pending = [];
    this.hub.remove(this, reason);
    const res = this.init.res;
    if (this.blocked) {
      // The client stopped reading: end() would wait on it forever and never emit 'close'.
      res.destroy();
    } else if (!res.writableEnded) {
      try {
        if (reason !== 'client') res.write(`: closing ${reason}\n\n`);
        res.end();
      } catch {
        res.destroy();
      }
    }
    for (const done of [...this.drainWaiters]) done();
  }
}

export interface RealtimeHubDeps {
  logger: Logger;
  limits: HubLimits;
  /** Current role of a user in a workspace (undefined when no longer a member). */
  resolveRole: (workspaceId: string, userId: string) => Promise<Role | undefined>;
}

export class RealtimeHub {
  private readonly byWorkspace = new Map<string, Set<Subscriber>>();
  private readonly byUser = new Map<string, Set<Subscriber>>();
  private total = 0;
  private draining = false;
  private heartbeat: NodeJS.Timeout | undefined;
  /** Concurrent replays per instance (each holds at most one cursor batch in memory). */
  private replaySlots: number;
  private readonly replayWaiters: (() => void)[] = [];
  private readonly log: Logger;

  constructor(private readonly deps: RealtimeHubDeps) {
    this.log = deps.logger.child({ component: 'sse' });
    this.replaySlots = deps.limits.maxConcurrentReplays ?? 8;
  }

  /**
   * Semaphore around replays (review H3): returns the release function, or null when no slot
   * frees up within `timeoutMs` or too many reconnects already wait (re-review RM3: the caller
   * answers 503 + Retry-After instead of queueing without bound).
   */
  async acquireReplay(
    timeoutMs = this.deps.limits.replaySlotTimeoutMs ?? 10_000,
  ): Promise<(() => void) | null> {
    if (this.replaySlots > 0) {
      this.replaySlots--;
    } else {
      if (this.replayWaiters.length >= (this.deps.limits.maxReplayQueue ?? 32)) return null;
      const got = await new Promise<boolean>((resolve) => {
        const waiter = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          const i = this.replayWaiters.indexOf(waiter);
          if (i >= 0) this.replayWaiters.splice(i, 1);
          resolve(false);
        }, timeoutMs);
        timer.unref();
        this.replayWaiters.push(waiter);
      });
      if (!got) return null;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.replayWaiters.shift();
      if (next) next();
      else this.replaySlots++;
    };
  }

  start(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const set of this.byWorkspace.values()) {
        for (const s of set) s.write(': hb\n\n');
      }
    }, this.deps.limits.heartbeatMs);
    this.heartbeat.unref();
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.closeAll('shutdown');
  }

  get size(): number {
    return this.total;
  }

  countFor(userId: string): number {
    return this.byUser.get(userId)?.size ?? 0;
  }

  canOpen(workspaceId: string, userId: string): OpenRefusal | null {
    const l = this.deps.limits;
    if (this.draining) return 'draining';
    if (this.total >= l.perInstance) return 'instance';
    if ((this.byWorkspace.get(workspaceId)?.size ?? 0) >= l.perWorkspace) return 'workspace';
    if ((this.byUser.get(userId)?.size ?? 0) >= l.perUser) return 'user';
    return null;
  }

  register(init: SubscriberInit): Subscriber {
    const s = new Subscriber(
      init,
      init.role,
      this,
      this.deps.limits.maxBufferedBytes ?? 1024 * 1024,
      this.deps.limits.maxReplayBuffer ?? 2_000,
    );
    let ws = this.byWorkspace.get(init.workspaceId);
    if (!ws) this.byWorkspace.set(init.workspaceId, (ws = new Set()));
    ws.add(s);
    let user = this.byUser.get(init.userId);
    if (!user) this.byUser.set(init.userId, (user = new Set()));
    user.add(s);
    this.total++;
    return s;
  }

  /** Called by Subscriber.close(). */
  remove(s: Subscriber, reason: CloseReason): void {
    const ws = this.byWorkspace.get(s.workspaceId);
    const user = this.byUser.get(s.userId);
    if (ws?.delete(s)) {
      this.total--;
      if (ws.size === 0) this.byWorkspace.delete(s.workspaceId);
    }
    if (user?.delete(s) && user.size === 0) this.byUser.delete(s.userId);
    if (reason !== 'client' && reason !== 'shutdown') {
      this.log.info({ reason, workspaceId: s.workspaceId, userId: s.userId }, 'sse stream closed');
    }
  }

  /** Fan-out of one committed event to this instance's subscribers of its workspace. */
  dispatch(event: EventDoc): void {
    const set = this.byWorkspace.get(event.workspaceId);
    if (!set) return;
    for (const s of [...set]) s.offer(event);
  }

  closeAll(reason: CloseReason): void {
    for (const set of [...this.byWorkspace.values()]) {
      for (const s of [...set]) s.close(reason);
    }
  }

  /** Shutdown: refuse new streams and end the open ones so clients move to a live instance. */
  beginDrain(): void {
    this.draining = true;
    this.closeAll('shutdown');
  }

  /** Revocation (ADR-0007 item 7): applied on every instance via the system event bus. */
  onSystemEvent(event: SystemEvent): void {
    switch (event.type) {
      case 'membership.changed': {
        const subs = [...(this.byUser.get(event.userId) ?? [])].filter(
          (s) => s.workspaceId === event.workspaceId,
        );
        if (subs.length === 0) return;
        this.deps
          .resolveRole(event.workspaceId, event.userId)
          .then((role) => {
            for (const s of subs) {
              if (!role || !hasPermission(role, 'tickets.read')) s.close('revoked');
              else s.role = role;
            }
          })
          .catch((err: unknown) => {
            this.log.warn({ err }, 'membership re-check failed; closing affected streams');
            for (const s of subs) s.close('revoked');
          });
        return;
      }
      case 'user.disabled':
        for (const s of [...(this.byUser.get(event.userId) ?? [])]) s.close('revoked');
        return;
      case 'sessions.revoked':
        for (const s of [...(this.byUser.get(event.userId) ?? [])]) {
          if (event.familyIds === 'all' || event.familyIds.includes(s.init.sessionId)) {
            s.close('revoked');
          }
        }
        return;
      case 'workspace.deleted':
        for (const s of [...(this.byWorkspace.get(event.workspaceId) ?? [])]) s.close('revoked');
        return;
      case 'notification.read':
        // Only the member's own streams in that workspace (ADR-0024); nobody else's.
        for (const s of this.byUser.get(event.userId) ?? []) {
          if (s.workspaceId === event.workspaceId) {
            s.sendUnsequenced('notification.read', event.change, {
              type: 'user',
              id: event.userId,
            });
          }
        }
        return;
      default:
        return;
    }
  }
}
