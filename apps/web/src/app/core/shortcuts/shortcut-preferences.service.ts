import { Injectable, inject, signal } from '@angular/core';
import { PreferenceStore } from '../storage/preference-store';

export const SINGLE_KEY_SHORTCUTS_KEY = 'rs.shortcuts.singleKey';

/**
 * Single-character shortcuts (`/`, `[`, `G` then a letter) can be switched off (WCAG 2.1.4):
 * speech-input users can trigger them by speaking words. Modifier shortcuts (Ctrl/Cmd+K)
 * stay on. Persisted per browser; on by default.
 */
@Injectable({ providedIn: 'root' })
export class ShortcutPreferencesService {
  private readonly store = inject(PreferenceStore);
  private readonly _singleKey = signal(this.store.get(SINGLE_KEY_SHORTCUTS_KEY) !== 'off');
  readonly singleKeyEnabled = this._singleKey.asReadonly();

  setSingleKeyEnabled(enabled: boolean): void {
    this._singleKey.set(enabled);
    this.store.set(SINGLE_KEY_SHORTCUTS_KEY, enabled ? 'on' : 'off');
  }
}
