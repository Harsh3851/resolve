import { DOCUMENT } from '@angular/common';
import {
  DestroyRef,
  Injectable,
  InjectionToken,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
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
  ReplaySubject,
  Subject,
  type Subscription,
  catchError,
  map,
  merge,
  mergeMap,
  of,
  share,
  switchMap,
  takeUntil,
  timer,
} from 'rxjs';
import { SessionTokens } from '../auth/session-tokens';
import { endpoint } from '../identity/endpoints';
import { NetworkStatusService } from '../network/network-status.service';
import { type SseConnection, SseClient } from './sse-client';
import { type SseMessage } from './sse-parser';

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

/**
 * `polling`: the server refused the stream (the per-user cap, capacity): pages refresh on a
 * timer while the tab is visible and the stream is retried slowly. `paused`: released while the
 * tab is in the background; it resumes (with replay) when the tab is shown again.
 */
export type LiveState =
  'idle' | 'connecting' | 'live' | 'reconnecting' | 'polling' | 'paused' | 'offline' | 'stopped';

/** Keep the stream open briefly after the last page leaves (inbox <-> ticket navigation). */
const LINGER_MS = 15_000;
/** A tab hidden this long gives its stream back (each user may hold only a few). */
export const HIDDEN_RELEASE_MS = 5 * 60_000;
/** While the stream is refused, visible pages refetch this often (a synthetic `reset`). */
export const FALLBACK_POLL_MS = 30_000;

/** The two delays above, injectable so tests can shorten them. */
export const REALTIME_TIMING = new InjectionToken<{
  readonly hiddenReleaseMs: number;
  readonly fallbackPollMs: number;
}>('REALTIME_TIMING', {
  providedIn: 'root',
  factory: () => ({ hiddenReleaseMs: HIDDEN_RELEASE_MS, fallbackPollMs: FALLBACK_POLL_MS }),
});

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
  /** Ends the stream at once (workspace switch, sign-out): no linger, subscribers complete. */
  readonly retire: ReplaySubject<void>;
}

/**
 * The tab's realtime hub (ADR-0008, ADR-0024): one stream for the active workspace, shared
 * by the shell (notification centre, counts) and every page that subscribes. The shell
 * `activate`s the active workspace, which keeps the stream open while signed in; switching
 * workspace or signing out retires the old stream at once. The SSE client resumes with
 * `Last-Event-ID` on reconnect, so the server replays what was missed; `reset` (and a manual
 * restart after the stream stopped) tells subscribers to refetch.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceEvents {
  private readonly sse = inject(SseClient);
  private readonly tokens = inject(SessionTokens);
  private readonly network = inject(NetworkStatusService);
  private stream: Stream | null = null;
  private held: { readonly workspaceId: string; readonly subscription: Subscription } | null = null;
  private readonly doc = inject(DOCUMENT);
  private readonly timing = inject(REALTIME_TIMING);
  private readonly connection = signal<SseConnection | null>(null);
  /** Synthetic refreshes for pages while the stream is refused (visible tabs only). */
  private readonly fallbackTicks = new Subject<void>();
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;

  readonly state = computed<LiveState>(() => {
    const c = this.connection();
    if (!c) return 'idle';
    const s = c.state();
    if (s === 'open') return 'live';
    if (s === 'suspended') return 'paused';
    if (!this.network.online()) return 'offline';
    switch (s) {
      case 'connecting':
        return 'connecting';
      case 'reconnecting':
        return 'reconnecting';
      case 'throttled':
        return 'polling';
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

    // A background tab releases its stream after a while and resumes it (Last-Event-ID replay)
    // when shown again, so hidden tabs do not hold the user's few streams for good.
    const onVisibility = (): void => {
      if (this.doc.visibilityState === 'hidden') {
        this.hiddenTimer ??= setTimeout(() => {
          this.hiddenTimer = null;
          this.connection()?.suspend();
        }, this.timing.hiddenReleaseMs);
        return;
      }
      if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
      this.connection()?.resume();
      // Refused meanwhile: refresh what is on screen now rather than at the next tick.
      if (this.state() === 'polling') this.fallbackTicks.next();
    };
    this.doc.addEventListener('visibilitychange', onVisibility);
    const poll = setInterval(() => {
      if (this.state() === 'polling' && this.doc.visibilityState !== 'hidden') {
        this.fallbackTicks.next();
      }
    }, this.timing.fallbackPollMs);
    inject(DestroyRef).onDestroy(() => {
      this.doc.removeEventListener('visibilitychange', onVisibility);
      clearInterval(poll);
      if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    });
  }

  /**
   * Holds the stream of the active workspace open (null: signed out or no workspace). A
   * different workspace retires the previous stream immediately, so a tab never keeps two.
   */
  activate(workspaceId: string | null): void {
    const held = this.held;
    // Same workspace and still holding its live stream: nothing to do. A hold whose stream was
    // retired meanwhile (another workspace's events() replaced it) is renewed.
    if (
      held?.workspaceId === workspaceId &&
      !held.subscription.closed &&
      this.stream?.workspaceId === workspaceId
    ) {
      return;
    }
    this.held?.subscription.unsubscribe();
    this.held = null;
    if (!workspaceId) {
      this.retireCurrent();
      return;
    }
    // Errors are swallowed inside the stream; the hold only keeps the connection open.
    this.held = { workspaceId, subscription: this.events(workspaceId).subscribe() };
  }

  /** Events of one workspace; the connection opens on the first subscriber. */
  events(workspaceId: string): Observable<LiveEvent> {
    if (this.stream?.workspaceId !== workspaceId) {
      this.retireCurrent();
      this.stream = this.open(workspaceId);
    }
    return this.stream.events;
  }

  /** Reconnects a stopped stream; subscribers get a `reset` so they refetch. */
  restart(): void {
    const stream = this.stream;
    if (stream) stream.restarts.next(stream.restarts.value + 1);
  }

  private retireCurrent(): void {
    const stream = this.stream;
    if (!stream) return;
    this.stream = null;
    stream.retire.next();
    stream.retire.complete();
    this.connection.set(null);
  }

  private open(workspaceId: string): Stream {
    const restarts = new BehaviorSubject(0);
    // Replays, so a late subscriber holding the old observable completes instead of reopening.
    const retire = new ReplaySubject<void>(1);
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
        // A tab that is already hidden when the stream opens still releases it in time.
        if (this.doc.visibilityState === 'hidden' && !this.hiddenTimer) {
          this.hiddenTimer = setTimeout(() => {
            this.hiddenTimer = null;
            this.connection()?.suspend();
          }, this.timing.hiddenReleaseMs);
        }
        const frames = merge(
          connection.events.pipe(
            mergeMap((msg) => {
              const event = parseFrame(msg);
              return event ? of(event) : EMPTY;
            }),
            // Stopped (401 after refresh, 4xx): the state says so; pages keep working.
            catchError(() => EMPTY),
          ),
          // Refused by the server: pages refetch on a timer (they already handle `reset`).
          this.fallbackTicks.pipe(map((): LiveEvent => ({ kind: 'reset' }))),
        );
        return attempt > 0
          ? new Observable<LiveEvent>((subscriber) => {
              subscriber.next({ kind: 'reset' });
              return frames.subscribe(subscriber);
            })
          : frames;
      }),
      takeUntil(retire),
      share({ resetOnRefCountZero: () => timer(LINGER_MS) }),
    );
    return { workspaceId, events, restarts, retire };
  }
}
