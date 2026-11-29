import { TestBed } from '@angular/core/testing';
import { PreferenceStore } from '../storage/preference-store';
import { THEME_STORAGE_KEY, ThemeService } from './theme.service';

class MemoryStore {
  readonly data = new Map<string, string>();
  get(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  set(key: string, value: string): void {
    this.data.set(key, value);
  }
  remove(key: string): void {
    this.data.delete(key);
  }
}

describe('ThemeService', () => {
  let store: MemoryStore;
  let root: HTMLElement;

  function create(): ThemeService {
    TestBed.configureTestingModule({ providers: [{ provide: PreferenceStore, useValue: store }] });
    return TestBed.inject(ThemeService);
  }

  beforeEach(() => {
    store = new MemoryStore();
    root = document.documentElement;
  });

  afterEach(() => {
    delete root.dataset['theme'];
    root.style.colorScheme = '';
  });

  it('defaults to the system preference when nothing is stored', () => {
    const theme = create();
    expect(theme.preference()).toBe('system');
    const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    expect(theme.resolved()).toBe(systemDark ? 'dark' : 'light');
    expect(root.dataset['theme']).toBe(theme.resolved());
  });

  it('applies and persists an explicit choice', () => {
    const theme = create();
    theme.setPreference('dark');
    expect(theme.resolved()).toBe('dark');
    expect(root.dataset['theme']).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    expect(store.get(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('restores a stored preference and ignores invalid stored values', () => {
    store.set(THEME_STORAGE_KEY, 'light');
    expect(create().resolved()).toBe('light');

    TestBed.resetTestingModule();
    store.set(THEME_STORAGE_KEY, 'sepia');
    expect(create().preference()).toBe('system');
  });

  it('follows a theme change made in another tab', () => {
    const theme = create();
    theme.setPreference('light');
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'dark' }));
    expect(theme.preference()).toBe('dark');
    expect(root.dataset['theme']).toBe('dark');
  });

  it('toggle flips the resolved theme and pins it', () => {
    const theme = create();
    theme.setPreference('light');
    theme.toggle();
    expect(theme.preference()).toBe('dark');
    theme.toggle();
    expect(theme.preference()).toBe('light');
  });
});
