import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { PreferenceStore } from '../storage/preference-store';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

/** Must match the key read by `public/theme-init.js` (applied before first paint). */
export const THEME_STORAGE_KEY = 'rs.theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

function isPreference(value: string | null): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

/**
 * Light / dark / system theme. The resolved theme is written to `<html data-theme>` (tokens
 * switch on it) and `color-scheme` (native controls and Material follow it).
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly doc = inject(DOCUMENT);
  private readonly store = inject(PreferenceStore);
  private readonly media = this.doc.defaultView?.matchMedia(DARK_QUERY) ?? null;

  private readonly systemPrefersDark = signal(this.media?.matches ?? false);
  private readonly _preference = signal<ThemePreference>(this.readPreference());

  readonly preference = this._preference.asReadonly();
  readonly resolved = computed<ResolvedTheme>(() => {
    const pref = this._preference();
    if (pref !== 'system') return pref;
    return this.systemPrefersDark() ? 'dark' : 'light';
  });

  constructor() {
    const onChange = (e: MediaQueryListEvent): void => {
      this.systemPrefersDark.set(e.matches);
      this.apply();
    };
    this.media?.addEventListener('change', onChange);
    inject(DestroyRef).onDestroy(() => this.media?.removeEventListener('change', onChange));
    this.apply();
  }

  setPreference(preference: ThemePreference): void {
    this._preference.set(preference);
    this.store.set(THEME_STORAGE_KEY, preference);
    this.apply();
  }

  /** Flips between light and dark, pinning an explicit choice. */
  toggle(): void {
    this.setPreference(this.resolved() === 'dark' ? 'light' : 'dark');
  }

  private readPreference(): ThemePreference {
    const stored = this.store.get(THEME_STORAGE_KEY);
    return isPreference(stored) ? stored : 'system';
  }

  private apply(): void {
    const theme = this.resolved();
    const root = this.doc.documentElement;
    root.dataset['theme'] = theme;
    root.style.colorScheme = theme;
  }
}
