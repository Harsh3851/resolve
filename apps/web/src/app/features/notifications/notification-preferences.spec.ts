import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthService } from '../../core/identity/auth.service';
import { clearNotificationKeys } from '../../core/storage/notification-keys';
import { PreferenceStore } from '../../core/storage/preference-store';
import { announcedKey } from './notification-centre';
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
    expect(prefs.prefs()).toEqual({ sound: false, desktop: false, preview: false });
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
    expect(blocked.prefs()).toEqual({ sound: false, desktop: false, preview: false });
    user.set(null);
    blocked.set('sound', true);
    expect(writes.length).toBe(1);
    expect(blocked.prefs()).toEqual({ sound: false, desktop: false, preview: false });
  });
});

describe('clearNotificationKeys (sign-out)', () => {
  it("removes the member's marks and preferences, nobody else's", () => {
    localStorage.setItem(announcedKey('U1', 'W1'), '[]');
    localStorage.setItem(notificationPrefKey('U1', 'sound'), 'on');
    localStorage.setItem(notificationPrefKey('U2', 'sound'), 'on');
    clearNotificationKeys('U1');
    expect(localStorage.getItem(announcedKey('U1', 'W1'))).toBeNull();
    expect(localStorage.getItem(notificationPrefKey('U1', 'sound'))).toBeNull();
    expect(localStorage.getItem(notificationPrefKey('U2', 'sound'))).toBe('on');
    localStorage.removeItem(notificationPrefKey('U2', 'sound'));
  });
});

describe('NotificationSound', () => {
  class FakeContext {
    static made = 0;
    state: AudioContextState = 'suspended';
    currentTime = 0;
    oscillators = 0;
    destination = {};
    constructor() {
      FakeContext.made++;
    }
    resume(): Promise<void> {
      this.state = 'running';
      return Promise.resolve();
    }
    createOscillator() {
      this.oscillators++;
      return {
        type: '',
        frequency: { value: 0 },
        connect: (g: unknown) => g,
        start: () => undefined,
        stop: () => undefined,
      };
    }
    createGain() {
      const ramp = () => undefined;
      return {
        gain: { setValueAtTime: ramp, exponentialRampToValueAtTime: ramp },
        connect: (d: unknown) => d,
      };
    }
  }
  const win = window as unknown as { AudioContext?: unknown };
  let original: unknown;

  beforeEach(() => {
    original = win.AudioContext;
    win.AudioContext = FakeContext;
    FakeContext.made = 0;
  });
  afterEach(() => {
    win.AudioContext = original;
  });

  it('does nothing (and keeps the cooldown) until a gesture has unlocked audio', async () => {
    const sound = TestBed.inject(NotificationSound);
    // No context is ever created outside a gesture, and nothing is queued to play late.
    expect(sound.play(1_000)).toBeFalse();
    expect(FakeContext.made).toBe(0);
    expect(await sound.unlock()).toBeTrue();
    expect(FakeContext.made).toBe(1);
    expect(sound.play(1_000)).toBeTrue();
    expect(sound.play(1_000 + SOUND_COOLDOWN_MS - 1)).toBeFalse();
    expect(sound.play(1_000 + SOUND_COOLDOWN_MS)).toBeTrue();
  });

  it('after a reload, unlocks on the next click or key press', async () => {
    const sound = TestBed.inject(NotificationSound);
    sound.armUnlock();
    expect(FakeContext.made).toBe(0);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(sound.ready).toBeTrue();
    expect(sound.play()).toBeTrue();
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
