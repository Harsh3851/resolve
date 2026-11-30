import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  SSE_EVENT_DATA,
  type SseActor,
  type SseEventData,
  type SseEventType,
  sseEventEnvelopeSchema,
} from '@resolve/shared';
import {
  BehaviorSubject,
  EMPTY,
  Observable,
  catchError,
  mergeMap,
  of,
  share,
  switchMap,
  timer,
} from 'rxjs';
import { SessionTokens } from '../../../core/auth/session-tokens';
import { endpoint } from '../../../core/identity/endpoints';
import { NetworkStatusService } from '../../../core/network/network-status.service';
import { type SseConnection, SseClient } from '../../../core/realtime/sse-client';
import { type SseMessage } from '../../../core/realtime/sse-parser';

export type DomainEvent = {
  [T in SseEventType]: {
    readonly kind: 'event';
    readonly type: T;
    readonly data: SseEventData<T>;
    readonly actor: SseActor;
    readonly seq: number;
  };
}[SseEventType];

/** `reset`: history is gone (or the stream restarted); refetch what is on screen. */
export type LiveEvent = DomainEvent | { readonly kind: 'reset' };

export type LiveState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'offline' | 'stopped';

/** Keep the stream open briefly after the last page leaves (inbox <-> ticket navigation). */
const LINGER_MS = 15_000;

/** Parses one SSE frame; unknown or malformed frames are dropped, never thrown. */
export function parseFrame(msg: SseMessage): LiveEvent | null {
  if (msg.event === 'reset') return { kind: 'reset' };
  if (!(msg.event in SSE_EVENT_DATA)) return null;
  let json: unknown;
  try {
    json = JSON.parse(msg.data);
  } catch {
    return null;
  }
  const envelope = sseEventEnvelopeSchema.safeParse(json);
  if (!envelope.success || envelope.data.type !== msg.event) return null;
  const type = envelope.data.type;
  const data = SSE_EVENT_DATA[type].safeParse(envelope.data.data);
  if (!data.success) return null;
  return {
    kind: 'event',
    type,
    data: data.data,
    actor: envelope.data.actor,
    seq: envelope.data.seq,
  } as DomainEvent;
}

interface Stream {
  readonly workspaceId: string;
  readonly events: Observable<LiveEvent>;
  readonly restarts: BehaviorSubject<number>;
}

/**
 * One realtime stream per workspace (ADR-0008), shared by every page that subscribes.
 * The SSE client resumes with `Last-Event-ID` on reconnect, so the server replays what was
 * missed; `reset` (and a manual restart after the stream stopped) tells pages to refetch.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceEvents {
  private readonly sse = inject(SseClient);
  private readonly tokens = inject(SessionTokens);
  private readonly network = inject(NetworkStatusService);
  private stream: Stream | null = null;
  private readonly connection = signal<SseConnection | null>(null);

  readonly state = computed<LiveState>(() => {
    const c = this.connection();
    if (!c) return 'idle';
    const s = c.state();
    if (s === 'open') return 'live';
    if (!this.network.online()) return 'offline';
    switch (s) {
      case 'connecting':
        return 'connecting';
      case 'reconnecting':
        return 'reconnecting';
      case 'closed':
      case 'unauthorized':
        return 'stopped';
      case 'idle':
        return 'idle';
    }
  });

  constructor() {
    // A network change usually leaves a dead TCP connection that only the idle watchdog
    // would notice (about a minute). Reconnect at once on offline and on online instead:
    // offline shows the state immediately, online resumes with Last-Event-ID (replay).
    let previous = this.network.online();
    effect(() => {
      const online = this.network.online();
      if (online === previous) return;
      previous = online;
      untracked(() => {
        this.connection()?.reconnect();
      });
    });
  }

  /** Events of one workspace; the connection opens on the first subscriber. */
  events(workspaceId: string): Observable<LiveEvent> {
    if (this.stream?.workspaceId !== workspaceId) this.stream = this.open(workspaceId);
    return this.stream.events;
  }

  /** Reconnects a stopped stream; subscribers get a `reset` so they refetch. */
  restart(): void {
    const stream = this.stream;
    if (stream) stream.restarts.next(stream.restarts.value + 1);
  }

  private open(workspaceId: string): Stream {
    const restarts = new BehaviorSubject(0);
    const url = endpoint('streamEvents', { workspaceId });
    const events = restarts.pipe(
      switchMap((attempt) => {
        const connection = this.sse.connect(url, {
          headers: (): Record<string, string> => {
            const token = this.tokens.token;
            return token ? { Authorization: `Bearer ${token}` } : {};
          },
          onUnauthorized: async () => {
            const result = await this.tokens.refresh();
            if (result.kind === 'token') return true;
            // Outage: wait for the session layer to reconnect rather than giving up.
            if (result.kind === 'transient') return (await this.tokens.untilSettled()) !== null;
            return false;
          },
          maxDelayMs: 15_000,
        });
        this.connection.set(connection);
        const frames = connection.events.pipe(
          mergeMap((msg) => {
            const event = parseFrame(msg);
            return event ? of(event) : EMPTY;
          }),
          // Stopped (401 after refresh, 4xx): the state says so; pages keep working.
          catchError(() => EMPTY),
        );
        return attempt > 0
          ? new Observable<LiveEvent>((subscriber) => {
              subscriber.next({ kind: 'reset' });
              return frames.subscribe(subscriber);
            })
          : frames;
      }),
      share({ resetOnRefCountZero: () => timer(LINGER_MS) }),
    );
    return { workspaceId, events, restarts };
  }
}
