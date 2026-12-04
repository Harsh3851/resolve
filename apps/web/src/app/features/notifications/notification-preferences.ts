import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthService } from '../../core/identity/auth.service';
import { notificationKeyPrefix } from '../../core/storage/notification-keys';
import { PreferenceStore } from '../../core/storage/preference-store';

export type NotificationPrefName = 'sound' | 'desktop' | 'preview';

/** Per-user keys, so people sharing a browser keep apart (all removed on sign-out). */
export const notificationPrefKey = (userId: string, name: NotificationPrefName): string =>
  `${notificationKeyPrefix(userId)}${name}`;

export interface NotificationPrefs {
  /** A short chime when something new arrives. */
  readonly sound: boolean;
  /** A system notification while the tab is in the background. */
  readonly desktop: boolean;
  /**
   * Desktop notifications show the customer and message text. Off by default: a system
   * notification can be read on a locked or shared screen, so it says only "New ticket #12".
   */
  readonly preview: boolean;
}

const OFF: NotificationPrefs = { sound: false, desktop: false, preview: false };

/**
 * Opt-in alert preferences (Settings > Preferences > Notifications). All are off by default and
 * live in this browser only, until sign-out: there are no server-side preferences, and
 * permission for desktop notifications is per browser anyway. Storage failures fall back to
 * "off".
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
    const on = (name: NotificationPrefName): boolean =>
      this.store.get(notificationPrefKey(userId, name)) === 'on';
    return { sound: on('sound'), desktop: on('desktop'), preview: on('preview') };
  });

  set(name: NotificationPrefName, on: boolean): void {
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
