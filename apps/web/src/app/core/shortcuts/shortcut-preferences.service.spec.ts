import { TestBed } from '@angular/core/testing';
import { PreferenceStore } from '../storage/preference-store';
import {
  SINGLE_KEY_SHORTCUTS_KEY,
  ShortcutPreferencesService,
} from './shortcut-preferences.service';

describe('ShortcutPreferencesService', () => {
  let stored: Map<string, string>;

  function create(): ShortcutPreferencesService {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: PreferenceStore,
          useValue: {
            get: (k: string) => stored.get(k) ?? null,
            set: (k: string, v: string) => stored.set(k, v),
          },
        },
      ],
    });
    return TestBed.inject(ShortcutPreferencesService);
  }

  beforeEach(() => {
    stored = new Map();
  });

  it('defaults to on and persists turning single-key shortcuts off', () => {
    const prefs = create();
    expect(prefs.singleKeyEnabled()).toBeTrue();
    prefs.setSingleKeyEnabled(false);
    expect(prefs.singleKeyEnabled()).toBeFalse();
    expect(stored.get(SINGLE_KEY_SHORTCUTS_KEY)).toBe('off');
  });

  it('restores the stored choice', () => {
    stored.set(SINGLE_KEY_SHORTCUTS_KEY, 'off');
    expect(create().singleKeyEnabled()).toBeFalse();
  });
});
