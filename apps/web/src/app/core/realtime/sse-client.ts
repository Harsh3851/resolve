import { Injectable, InjectionToken, inject, signal } from '@angular/core';
import { Observable, share } from 'rxjs';
import { type SseMessage, SseParser } from './sse-parser';

/** `unauthorized` is terminal: credentials could not be renewed (sign in again). */
export type SseState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'unauthorized';

/** `fetch` is injected so tests can drive the client with a mocked stream. */
export const SSE_FETCH = new InjectionToken<typeof fetch>('SSE_FETCH', {
  providedIn: 'root',
  factory: () => globalThis.fetch.bind(globalThis),
});

/** ADR-0008: the server sends a heartbeat comment every 25 s. */
export const HEARTBEAT_INTERVAL_MS = 25_000;

export interface SseConnectOptions {
  /** Headers for each (re)connect, e.g. the current bearer token. Never put tokens in URLs. */
  readonly headers?: () => Record<string, string>;
  /**
   * Called on 401. Resolve `true` after refreshing credentials to retry once; `false` (or a
   * second consecutive 401 after a refresh) ends the stream in the `unauthorized` state.
   */
  readonly onUnauthorized?: () => Promise<boolean>;
  /** Default reconnect delay before the server sends `retry:` (ADR-0008: 3000 ms). */
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Reconnect when nothing (not even a heartbeat) arrives for this long. Default 2.5 heartbeats. */
  readonly idleTimeoutMs?: number;
  /** Source of jitter; injectable for deterministic tests. */
  readonly random?: () => number;
}

export interface SseConnection {
  /** Hot and shared: subscribers share one connection; the last unsubscribe closes it. */
  readonly events: Observable<SseMessage>;
  readonly state: () => SseState;
  /**
   * Drops the current connection and reconnects now, resuming from the last event id (for
   * example when the browser reports a network change: a dead TCP connection would otherwise
   * only be noticed by the idle watchdog). No-op when no one is subscribed or it has stopped.
   */
  readonly reconnect: () => void;
}

export class SseHttpError extends Error {
  constructor(readonly status: number) {
    super(`Event stream failed with HTTP ${status}`);
    this.name = 'SseHttpError';
  }
}

/**
 * Fetch-based EventSource (ADR-0008): bearer header auth, `Last-Event-ID` resumption,
 * reconnect with exponential backoff plus jitter, one refresh-and-retry on 401 then a
 * terminal `unauthorized` state, an idle watchdog fed by heartbeats, a content-type check,
 * and a clean stop on HTTP 204.
 */
@Injectable({ providedIn: 'root' })
export class SseClient {
  private readonly fetchFn = inject(SSE_FETCH);

  connect(url: string, options: SseConnectOptions = {}): SseConnection {
    const state = signal<SseState>('idle');
    const fetchFn = this.fetchFn;
    const random = options.random ?? Math.random;
    const maxDelay = options.maxDelayMs ?? 30_000;
    const idleTimeout = options.idleTimeoutMs ?? HEARTBEAT_INTERVAL_MS * 2.5;
    let kick: (() => void) | null = null;

    const events = new Observable<SseMessage>((subscriber) => {
      const parser = new SseParser();
      let controller: AbortController | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let watchdog: ReturnType<typeof setTimeout> | null = null;
      let failures = 0;
      let refreshedSinceOpen = false;
      let stopped = false;
      // Read through a function: these flags change in callbacks TypeScript cannot follow.
      const isStopped = (): boolean => stopped;

      const delayFor = (): number => {
        const base = parser.retryMs ?? options.baseDelayMs ?? 3000;
        const exp = Math.min(maxDelay, base * 2 ** Math.max(0, failures - 1));
        return Math.round(exp * (0.5 + random() * 0.5));
      };

      const clearWatchdog = (): void => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = null;
      };

      const schedule = (): void => {
        clearWatchdog();
        if (stopped) return;
        state.set('reconnecting');
        timer = setTimeout(() => void open(), delayFor());
      };

      const fail = (err: unknown, terminal: SseState = 'closed'): void => {
        stopped = true;
        clearWatchdog();
        state.set(terminal);
        subscriber.error(err);
      };

      const open = async (): Promise<void> => {
        if (stopped) return;
        state.set(failures === 0 && parser.lastEventId === null ? 'connecting' : 'reconnecting');
        parser.resetForReconnect();
        const current = new AbortController();
        controller = current;
        // Read through a function, like isStopped: reconnect() swaps `controller` meanwhile.
        const superseded = (): boolean => controller !== current;
        const watch = { idled: false };
        const armWatchdog = (): void => {
          clearWatchdog();
          watchdog = setTimeout(() => {
            watch.idled = true;
            current.abort();
          }, idleTimeout);
        };
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          ...(options.headers?.() ?? {}),
        };
        if (parser.lastEventId !== null) headers['Last-Event-ID'] = parser.lastEventId;

        try {
          armWatchdog();
          const res = await fetchFn(url, { headers, signal: current.signal, cache: 'no-store' });
          if (res.status === 204) {
            stopped = true;
            clearWatchdog();
            state.set('closed');
            subscriber.complete();
            return;
          }
          if (res.status === 401) {
            clearWatchdog();
            // One refresh-and-retry per successful open; a repeat 401 is terminal, so a
            // revoked membership cannot spin against the refresh and stream endpoints.
            const refreshed =
              !refreshedSinceOpen && options.onUnauthorized
                ? await options.onUnauthorized()
                : false;
            if (refreshed && !isStopped()) {
              refreshedSinceOpen = true;
              void open();
            } else {
              fail(new SseHttpError(401), 'unauthorized');
            }
            return;
          }
          if (!res.ok || !res.body) {
            // 4xx other than 401/429 will not heal by retrying; 5xx and 503 caps might.
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
              fail(new SseHttpError(res.status));
              return;
            }
            failures++;
            schedule();
            return;
          }
          if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
            // Usually an SPA fallback or proxy error page: retry with backoff.
            void res.body.cancel();
            failures++;
            schedule();
            return;
          }

          state.set('open');
          failures = 0;
          refreshedSinceOpen = false;
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          for (;;) {
            armWatchdog();
            const { value, done } = await reader.read();
            if (done) break;
            for (const msg of parser.feed(value)) subscriber.next(msg);
          }
          if (superseded()) return;
          failures++;
          schedule();
        } catch (err: unknown) {
          const aborted = err instanceof DOMException && err.name === 'AbortError';
          // Superseded by reconnect(): the newer connection owns the retry schedule.
          if (isStopped() || superseded() || (aborted && !watch.idled)) return;
          failures++;
          schedule();
        }
      };

      kick = (): void => {
        if (stopped) return;
        if (timer) clearTimeout(timer);
        timer = null;
        clearWatchdog();
        // The aborted read ends quietly (an intentional abort is not a failure).
        controller?.abort();
        failures = 0;
        void open();
      };

      void open();

      return () => {
        kick = null;
        stopped = true;
        if (timer) clearTimeout(timer);
        clearWatchdog();
        controller?.abort();
        if (state() !== 'unauthorized') state.set('closed');
      };
    }).pipe(share());

    return {
      events,
      state: state.asReadonly(),
      reconnect: () => {
        kick?.();
      },
    };
  }
}
