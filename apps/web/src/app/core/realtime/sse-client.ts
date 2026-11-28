import { Injectable, InjectionToken, inject, signal } from '@angular/core';
import { Observable } from 'rxjs';
import { type SseMessage, SseParser } from './sse-parser';

export type SseState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** `fetch` is injected so tests can drive the client with a mocked stream. */
export const SSE_FETCH = new InjectionToken<typeof fetch>('SSE_FETCH', {
  providedIn: 'root',
  factory: () => globalThis.fetch.bind(globalThis),
});

export interface SseConnectOptions {
  /** Headers for each (re)connect, e.g. the current bearer token. Never put tokens in URLs. */
  readonly headers?: () => Record<string, string>;
  /**
   * Called on 401. Resolve `true` after refreshing credentials to reconnect immediately;
   * `false` ends the stream with an error.
   */
  readonly onUnauthorized?: () => Promise<boolean>;
  /** Default reconnect delay before the server sends `retry:` (ADR-0008: 3000 ms). */
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Source of jitter; injectable for deterministic tests. */
  readonly random?: () => number;
}

export interface SseConnection {
  readonly events: Observable<SseMessage>;
  readonly state: () => SseState;
}

export class SseHttpError extends Error {
  constructor(readonly status: number) {
    super(`Event stream failed with HTTP ${status}`);
    this.name = 'SseHttpError';
  }
}

/**
 * Fetch-based EventSource (ADR-0008): bearer header auth, `Last-Event-ID` resumption,
 * reconnect with exponential backoff plus jitter, refresh-and-retry on 401, and a clean
 * stop on HTTP 204. Subscribing opens the stream; unsubscribing aborts it.
 */
@Injectable({ providedIn: 'root' })
export class SseClient {
  private readonly fetchFn = inject(SSE_FETCH);

  connect(url: string, options: SseConnectOptions = {}): SseConnection {
    const state = signal<SseState>('idle');
    const fetchFn = this.fetchFn;
    const random = options.random ?? Math.random;
    const maxDelay = options.maxDelayMs ?? 30_000;

    const events = new Observable<SseMessage>((subscriber) => {
      const parser = new SseParser();
      let controller: AbortController | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let failures = 0;
      let stopped = false;

      const delayFor = (): number => {
        const base = parser.retryMs ?? options.baseDelayMs ?? 3000;
        const exp = Math.min(maxDelay, base * 2 ** Math.max(0, failures - 1));
        return Math.round(exp * (0.5 + random() * 0.5));
      };

      const schedule = (): void => {
        if (stopped) return;
        state.set('reconnecting');
        timer = setTimeout(() => void open(), delayFor());
      };

      const fail = (err: unknown): void => {
        stopped = true;
        state.set('closed');
        subscriber.error(err);
      };

      const open = async (): Promise<void> => {
        if (stopped) return;
        state.set(failures === 0 && parser.lastEventId === null ? 'connecting' : 'reconnecting');
        controller = new AbortController();
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          ...(options.headers?.() ?? {}),
        };
        if (parser.lastEventId !== null) headers['Last-Event-ID'] = parser.lastEventId;

        try {
          const res = await fetchFn(url, { headers, signal: controller.signal, cache: 'no-store' });
          if (res.status === 204) {
            stopped = true;
            state.set('closed');
            subscriber.complete();
            return;
          }
          if (res.status === 401) {
            const refreshed = options.onUnauthorized ? await options.onUnauthorized() : false;
            if (refreshed) {
              void open();
            } else {
              fail(new SseHttpError(401));
            }
            return;
          }
          if (!res.ok || !res.body) {
            // 4xx other than 401 will not heal by retrying; 5xx/503 caps might.
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
              fail(new SseHttpError(res.status));
              return;
            }
            failures++;
            schedule();
            return;
          }

          state.set('open');
          failures = 0;
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            for (const msg of parser.feed(value)) subscriber.next(msg);
          }
          failures++;
          schedule();
        } catch (err: unknown) {
          if (stopped || (err instanceof DOMException && err.name === 'AbortError')) return;
          failures++;
          schedule();
        }
      };

      void open();

      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        controller?.abort();
        state.set('closed');
      };
    });

    return { events, state: state.asReadonly() };
  }
}
