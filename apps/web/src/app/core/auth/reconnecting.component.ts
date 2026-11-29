import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { SessionTokens } from './session-tokens';

/**
 * Shown while the session cannot be confirmed because Resolve is unreachable or busy (for
 * example a cold-starting server answering 503). The session is kept; this is never a sign-out.
 * Lives in the initial bundle, so it uses plain markup and global button styles only.
 */
@Component({
  selector: 'rs-reconnecting',
  template: `
    <div class="card" role="status" aria-live="polite" data-testid="reconnecting">
      <span class="spinner" aria-hidden="true"></span>
      <h1 class="title">Reconnecting to Resolve…</h1>
      <p class="text">
        Resolve is not answering right now, so we cannot confirm your session yet. You are still
        signed in{{ seconds() > 0 ? '; trying again in ' + seconds() + ' s' : '' }}.
      </p>
      <button type="button" class="rs-btn rs-btn--secondary" (click)="tokens.retryNow()">
        Try now
      </button>
    </div>
  `,
  styles: `
    :host {
      position: fixed;
      inset: 0;
      z-index: 1000;
      display: grid;
      place-items: center;
      padding: var(--rs-space-4);
      background: var(--rs-surface-base);
    }
    .card {
      display: grid;
      justify-items: center;
      gap: var(--rs-space-3);
      max-width: 26rem;
      text-align: center;
    }
    .title {
      font: var(--rs-text-title);
    }
    .text {
      color: var(--rs-text-muted);
    }
    .spinner {
      width: 1.5rem;
      height: 1.5rem;
      border: 2px solid var(--rs-border-strong);
      border-top-color: var(--rs-accent);
      border-radius: 50%;
      animation: rs-spin 0.8s linear infinite;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReconnectingComponent {
  protected readonly tokens = inject(SessionTokens);
  private readonly now = signal(Date.now());
  protected readonly seconds = computed(() => {
    const at = this.tokens.nextRetryAt();
    return at ? Math.max(0, Math.ceil((at - this.now()) / 1000)) : 0;
  });

  constructor() {
    const timer = setInterval(() => {
      this.now.set(Date.now());
    }, 1000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
    });
  }
}
