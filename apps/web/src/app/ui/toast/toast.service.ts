import { DestroyRef, Injectable, inject, signal } from '@angular/core';

export type ToastTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface ToastOptions {
  readonly tone?: ToastTone;
  readonly description?: string;
  /** Auto-dismiss delay in ms; `null` keeps the toast until dismissed. */
  readonly duration?: number | null;
  readonly action?: { readonly label: string; readonly run: () => void };
}

export interface Toast {
  readonly id: number;
  readonly title: string;
  readonly tone: ToastTone;
  readonly description: string | null;
  readonly action: ToastOptions['action'] | null;
  readonly duration: number | null;
}

export const MAX_VISIBLE_TOASTS = 3;
const DEFAULT_DURATION = 5000;
const DANGER_DURATION = 8000;

interface TimerState {
  handle: ReturnType<typeof setTimeout> | null;
  remaining: number;
  startedAt: number;
}

/**
 * App-wide notifications. Toasts confirm or report on something the user just did; they
 * never carry the only copy of important information. Timers pause while a toast is hovered
 * or focused (WCAG 2.2.1), errors stay longer, and toasts with an action persist.
 */
@Injectable({ providedIn: 'root' })
export class ToastService {
  private readonly _toasts = signal<readonly Toast[]>([]);
  readonly toasts = this._toasts.asReadonly();
  private readonly timers = new Map<number, TimerState>();
  private nextId = 1;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      for (const t of this.timers.values()) if (t.handle) clearTimeout(t.handle);
      this.timers.clear();
    });
  }

  show(title: string, options: ToastOptions = {}): number {
    const tone = options.tone ?? 'neutral';
    const duration =
      options.duration !== undefined
        ? options.duration
        : options.action
          ? null
          : tone === 'danger'
            ? DANGER_DURATION
            : DEFAULT_DURATION;
    const toast: Toast = {
      id: this.nextId++,
      title,
      tone,
      description: options.description ?? null,
      action: options.action ?? null,
      duration,
    };
    const next = [...this._toasts(), toast];
    // Over the limit, evict the oldest auto-dismissing toast first so an action such as
    // "Undo" is not lost; persistent toasts go only when every visible toast is persistent.
    while (next.length > MAX_VISIBLE_TOASTS) {
      const idx = next.findIndex((t) => t.duration !== null && t.id !== toast.id);
      const [dropped] = next.splice(idx === -1 ? 0 : idx, 1);
      if (dropped) this.clearTimer(dropped.id);
    }
    this._toasts.set(next);
    if (duration !== null) this.startTimer(toast.id, duration);
    return toast.id;
  }

  success(title: string, options: Omit<ToastOptions, 'tone'> = {}): number {
    return this.show(title, { ...options, tone: 'success' });
  }

  error(title: string, options: Omit<ToastOptions, 'tone'> = {}): number {
    return this.show(title, { ...options, tone: 'danger' });
  }

  info(title: string, options: Omit<ToastOptions, 'tone'> = {}): number {
    return this.show(title, { ...options, tone: 'info' });
  }

  dismiss(id: number): void {
    this.clearTimer(id);
    this._toasts.update((list) => list.filter((t) => t.id !== id));
  }

  clear(): void {
    for (const id of this.timers.keys()) this.clearTimer(id);
    this._toasts.set([]);
  }

  /** Pause auto-dismiss (hover / focus inside the toast). */
  pause(id: number): void {
    const t = this.timers.get(id);
    if (!t?.handle) return;
    clearTimeout(t.handle);
    t.handle = null;
    t.remaining = Math.max(0, t.remaining - (Date.now() - t.startedAt));
  }

  resume(id: number): void {
    const t = this.timers.get(id);
    if (!t || t.handle) return;
    this.startTimer(id, t.remaining);
  }

  private startTimer(id: number, ms: number): void {
    const state: TimerState = { handle: null, remaining: ms, startedAt: Date.now() };
    state.handle = setTimeout(() => {
      this.dismiss(id);
    }, ms);
    this.timers.set(id, state);
  }

  private clearTimer(id: number): void {
    const t = this.timers.get(id);
    if (t?.handle) clearTimeout(t.handle);
    this.timers.delete(id);
  }
}
