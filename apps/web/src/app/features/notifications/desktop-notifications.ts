import { DOCUMENT } from '@angular/common';
import { Injectable, inject, signal } from '@angular/core';

export type DesktopPermission = 'unsupported' | 'default' | 'granted' | 'denied';

/** The browser's Notification API (named apart from the feed's `Notification` type). */
type SystemNotificationCtor = typeof globalThis.Notification;

export interface DesktopAlert {
  readonly title: string;
  readonly body: string;
  /** Same tag, one system notification: other tabs and repeats replace instead of stacking. */
  readonly tag: string;
  readonly onClick: () => void;
}

/**
 * System notifications for a tab in the background. Permission is asked only from a click
 * (Settings), never on load; a denied or unsupported browser is reported, not retried.
 */
@Injectable({ providedIn: 'root' })
export class DesktopNotifications {
  private readonly win = inject(DOCUMENT).defaultView;
  private readonly _permission = signal<DesktopPermission>(this.read());
  readonly permission = this._permission.asReadonly();

  /** Must run inside a user gesture. Resolves with the resulting permission. */
  async request(): Promise<DesktopPermission> {
    const api = this.api();
    if (!api) return 'unsupported';
    try {
      await api.requestPermission();
    } catch {
      // Old Safari takes a callback and returns undefined; the read below still works.
    }
    const next = this.read();
    this._permission.set(next);
    return next;
  }

  /** Re-reads the permission (the person may have changed it in the browser's settings). */
  refresh(): void {
    this._permission.set(this.read());
  }

  /** Shows one alert if permitted. Returns whether it was shown. */
  show(alert: DesktopAlert): boolean {
    const api = this.api();
    if (!api || this.read() !== 'granted') return false;
    try {
      const n = new api(alert.title, { body: alert.body, tag: alert.tag, icon: '/favicon.svg' });
      n.onclick = () => {
        this.win?.focus();
        alert.onClick();
        n.close();
      };
      return true;
    } catch {
      // Some mobile browsers expose the API but only allow service-worker notifications.
      return false;
    }
  }

  private api(): SystemNotificationCtor | null {
    const w = this.win as (Window & { Notification?: SystemNotificationCtor }) | null;
    return w?.Notification ?? null;
  }

  private read(): DesktopPermission {
    const api = this.api();
    if (!api) return 'unsupported';
    const p = api.permission;
    return p === 'granted' || p === 'denied' ? p : 'default';
  }
}
