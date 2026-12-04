import { DOCUMENT } from '@angular/common';
import { Injectable, inject } from '@angular/core';

/** At most one chime in this window, however many notifications arrive. */
export const SOUND_COOLDOWN_MS = 10_000;

type AudioContextCtor = new () => AudioContext;

/**
 * A short two-tone chime made with Web Audio (no audio file to load or cache). Browsers only
 * let a page start audio inside a user gesture, so the context is created or resumed only by
 * `unlock()`: on the click that turns the sound on, or on the first click or key press after a
 * reload (`armUnlock()`). Until then `play()` does nothing and keeps the cooldown, and it never
 * queues a chime to sound late. Everything fails quietly: sound is optional.
 */
@Injectable({ providedIn: 'root' })
export class NotificationSound {
  private readonly doc = inject(DOCUMENT);
  private readonly win = this.doc.defaultView;
  private context: AudioContext | null = null;
  private lastAt = Number.NEGATIVE_INFINITY;
  private armed = false;

  get supported(): boolean {
    return this.ctor() !== null;
  }

  /** Whether a chime could sound right now (a running context from a gesture). */
  get ready(): boolean {
    return this.context?.state === 'running';
  }

  /** Creates or resumes the audio context. Call only inside a user gesture. */
  async unlock(): Promise<boolean> {
    if (!this.context) {
      const Ctor = this.ctor();
      if (!Ctor) return false;
      try {
        this.context = new Ctor();
      } catch {
        return false;
      }
    }
    if (this.context.state === 'suspended') {
      try {
        await this.context.resume();
      } catch {
        return false;
      }
    }
    return this.ready;
  }

  /** After a reload: unlock on the person's next click or key press (once). */
  armUnlock(): void {
    if (this.armed || this.ready || !this.supported) return;
    this.armed = true;
    const onGesture = (): void => {
      this.doc.removeEventListener('pointerdown', onGesture, true);
      this.doc.removeEventListener('keydown', onGesture, true);
      this.armed = false;
      void this.unlock();
    };
    this.doc.addEventListener('pointerdown', onGesture, true);
    this.doc.addEventListener('keydown', onGesture, true);
  }

  /**
   * Plays the chime now, unless one played within the cooldown or audio is not running yet
   * (then nothing is scheduled and the cooldown is not used). Returns whether it played.
   */
  play(now = Date.now()): boolean {
    if (now - this.lastAt < SOUND_COOLDOWN_MS) return false;
    const ctx = this.context;
    if (ctx?.state !== 'running') return false;
    try {
      const start = ctx.currentTime + 0.01;
      this.tone(ctx, 880, start, 0.12);
      this.tone(ctx, 1318.5, start + 0.13, 0.18);
      this.lastAt = now;
      return true;
    } catch {
      return false;
    }
  }

  private tone(ctx: AudioContext, frequency: number, at: number, length: number): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = frequency;
    // Soft attack and release: no click at either end, and quiet enough for an office.
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + length + 0.02);
  }

  private ctor(): AudioContextCtor | null {
    const w = this.win as {
      AudioContext?: AudioContextCtor;
      webkitAudioContext?: AudioContextCtor;
    } | null;
    return w?.AudioContext ?? w?.webkitAudioContext ?? null;
  }
}
