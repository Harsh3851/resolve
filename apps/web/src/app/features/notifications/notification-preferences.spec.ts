import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthService } from '../../core/identity/auth.service';
import { PreferenceStore } from '../../core/storage/preference-store';
import { DesktopNotifications } from './desktop-notifications';
import { NotificationPreferences, notificationPrefKey } from './notification-preferences';
import { NotificationSound, SOUND_COOLDOWN_MS } from './notification-sound';

describe('NotificationPreferences', () => {
  const user = signal<{ id: string } | null>({ id: 'U1' });

  function setup(store?: Partial<PreferenceStore>) {
    TestBed.configureTestingModule({
      providers: [
        { provide: AuthService, useValue: { user } },
        ...(store ? [{ provide: PreferenceStore, useValue: store }] : []),
      ],
    });
    return TestBed.inject(NotificationPreferences);
  }

  afterEach(() => {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('rs.notifications.')) localStorage.removeItem(k);
    }
    user.set({ id: 'U1' });
  });

  it('are off by default and stored per user', () => {
    const prefs = setup();
    expect(prefs.prefs()).toEqual({ sound: false, desktop: false });
    prefs.set('sound', true);
    expect(prefs.prefs().sound).toBeTrue();
    expect(localStorage.getItem(notificationPrefKey('U1', 'sound'))).toBe('on');
    user.set({ id: 'U2' });
    expect(prefs.prefs().sound).toBeFalse();
    user.set({ id: 'U1' });
    prefs.set('sound', false);
    expect(prefs.prefs().sound).toBeFalse();
    expect(localStorage.getItem(notificationPrefKey('U1', 'sound'))).toBeNull();
  });

  it('stay off when storage is blocked, and ignore writes while signed out', () => {
    const writes: string[] = [];
    const blocked = setup({
      get: () => null,
      set: (key: string) => writes.push(key),
      remove: () => undefined,
    });
    blocked.set('desktop', true);
    // The write was attempted, but a blocked store reads back nothing: still off.
    expect(writes).toEqual([notificationPrefKey('U1', 'desktop')]);
    expect(blocked.prefs()).toEqual({ sound: false, desktop: false });
    user.set(null);
    blocked.set('sound', true);
    expect(writes.length).toBe(1);
    expect(blocked.prefs()).toEqual({ sound: false, desktop: false });
  });
});

describe('NotificationSound', () => {
  it('plays at most once per cooldown', () => {
    const sound = TestBed.inject(NotificationSound);
    if (!sound.supported) {
      expect(sound.play(0)).toBeFalse();
      return;
    }
    expect(sound.play(1_000)).toBeTrue();
    expect(sound.play(1_000 + SOUND_COOLDOWN_MS - 1)).toBeFalse();
    expect(sound.play(1_000 + SOUND_COOLDOWN_MS)).toBeTrue();
  });
});

describe('DesktopNotifications', () => {
  it('reports the browser permission and shows nothing unless granted', () => {
    const desktop = TestBed.inject(DesktopNotifications);
    const permission = desktop.permission();
    expect(['unsupported', 'default', 'granted', 'denied']).toContain(permission);
    if (permission !== 'granted') {
      const alert = { title: 't', body: 'b', tag: 'x', onClick: () => undefined };
      expect(desktop.show(alert)).toBeFalse();
    }
  });
});
