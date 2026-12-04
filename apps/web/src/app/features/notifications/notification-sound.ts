import { DOCUMENT } from '@angular/common';
import { Injectable, inject } from '@angular/core';

/** At most one chime in this window, however many notifications arrive. */
export const SOUND_COOLDOWN_MS = 10_000;

type AudioContextCtor = new () => AudioContext;

/**
 * A short two-tone chime made with Web Audio (no audio file to load or cache). Browsers only
 * let a page play sound after a user gesture, so `unlock()` runs on the click that turns the
 * sound on; later chimes reuse that context. Everything fails quietly: sound is optional.
 */
@Injectable({ providedIn: 'root' })
export class NotificationSound {
  private readonly win = inject(DOCUMENT).defaultView;
  private context: AudioContext | null = null;
  private lastAt = Number.NEGATIVE_INFINITY;

  get supported(): boolean {
    return this.ctor() !== null;
  }

  /** Creates (or resumes) the audio context inside a user gesture. */
  unlock(): void {
    const ctx = this.ensure();
    if (ctx?.state === 'suspended') void ctx.resume().catch(() => undefined);
  }

  /** Plays the chime unless one played within the cooldown. Returns whether it played. */
  play(now = Date.now()): boolean {
    if (now - this.lastAt < SOUND_COOLDOWN_MS) return false;
    const ctx = this.ensure();
    if (!ctx) return false;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    this.lastAt = now;
    try {
      const start = ctx.currentTime + 0.01;
      this.tone(ctx, 880, start, 0.12);
      this.tone(ctx, 1318.5, start + 0.13, 0.18);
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

  private ensure(): AudioContext | null {
    if (this.context) return this.context;
    const Ctor = this.ctor();
    if (!Ctor) return null;
    try {
      this.context = new Ctor();
    } catch {
      return null;
    }
    return this.context;
  }

  private ctor(): AudioContextCtor | null {
    const w = this.win as {
      AudioContext?: AudioContextCtor;
      webkitAudioContext?: AudioContextCtor;
    } | null;
    return w?.AudioContext ?? w?.webkitAudioContext ?? null;
  }
}
