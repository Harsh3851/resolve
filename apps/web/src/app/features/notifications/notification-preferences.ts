import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthService } from '../../core/identity/auth.service';
import { PreferenceStore } from '../../core/storage/preference-store';

/** Per-user keys, so people sharing a browser keep their own choices. */
export const notificationPrefKey = (userId: string, name: 'sound' | 'desktop'): string =>
  `rs.notifications.${userId}.${name}`;

export interface NotificationPrefs {
  /** A short chime when something new arrives. */
  readonly sound: boolean;
  /** A system notification while the tab is in the background. */
  readonly desktop: boolean;
}

const OFF: NotificationPrefs = { sound: false, desktop: false };

/**
 * Opt-in alert preferences (Settings > Preferences > Notifications). Both are off by default
 * and live in this browser only: there are no server-side preferences, and permission for
 * desktop notifications is per browser anyway. Storage failures fall back to "off".
 */
@Injectable({ providedIn: 'root' })
export class NotificationPreferences {
  private readonly store = inject(PreferenceStore);
  private readonly auth = inject(AuthService);
  /** Bumped on every write so the computed below re-reads storage. */
  private readonly version = signal(0);

  readonly prefs = computed<NotificationPrefs>(() => {
    this.version();
    const userId = this.auth.user()?.id;
    if (!userId) return OFF;
    return {
      sound: this.store.get(notificationPrefKey(userId, 'sound')) === 'on',
      desktop: this.store.get(notificationPrefKey(userId, 'desktop')) === 'on',
    };
  });

  set(name: keyof NotificationPrefs, on: boolean): void {
    const userId = this.auth.user()?.id;
    if (!userId) return;
    const key = notificationPrefKey(userId, name);
    if (on) this.store.set(key, 'on');
    else this.store.remove(key);
    this.version.update((v) => v + 1);
  }

  /** Another tab changed a preference (the `storage` event). */
  refresh(): void {
    this.version.update((v) => v + 1);
  }
}
