import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { ButtonDirective } from '../../ui/button/button.directive';
import { type LiveState, WorkspaceEvents } from '../../core/realtime/workspace-events';

const LABELS: Record<LiveState, string> = {
  idle: 'Connecting',
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  // Calm on purpose: the page still refreshes, just on a timer instead of instantly.
  polling: 'Refreshing every 30 s',
  paused: 'Paused in the background',
  offline: 'Offline',
  stopped: 'Live updates paused',
};

/** Realtime stream state ("Live", "Reconnecting"...) with a reconnect action when stopped. */
@Component({
  selector: 'rs-live-indicator',
  imports: [ButtonDirective],
  template: `
    <span class="live" [attr.data-state]="state()" data-testid="live-indicator">
      <span class="dot" aria-hidden="true"></span>
      <span>{{ label() }}</span>
    </span>
    <span class="rs-visually-hidden" role="status">{{ announcement() }}</span>
    @if (state() === 'stopped') {
      <button type="button" rsButton size="sm" variant="link" (click)="events.restart()">
        Reconnect
      </button>
    }
  `,
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-1-5);
    }
    .live {
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-1-5);
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
      white-space: nowrap;
    }
    .dot {
      width: 0.5rem;
      height: 0.5rem;
      border-radius: var(--rs-radius-full);
      background: var(--rs-warning-solid);
    }
    [data-state='live'] .dot {
      background: var(--rs-success-solid);
    }
    [data-state='offline'] .dot,
    [data-state='polling'] .dot,
    [data-state='paused'] .dot,
    [data-state='stopped'] .dot {
      background: var(--rs-text-subtle);
    }
    @media (prefers-reduced-motion: no-preference) {
      [data-state='connecting'] .dot,
      [data-state='reconnecting'] .dot {
        animation: pulse 1.2s ease-in-out infinite;
      }
    }
    @keyframes pulse {
      50% {
        opacity: 0.35;
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LiveIndicatorComponent {
  protected readonly events = inject(WorkspaceEvents);
  protected readonly state = this.events.state;
  protected readonly label = computed(() => LABELS[this.state()]);
  /**
   * Screen readers hear only degradation and recovery, not "Connecting, Live" on every page
   * (review L5).
   */
  protected readonly announcement = signal('');

  constructor() {
    let degraded = false;
    effect(() => {
      const state = this.state();
      if (
        state === 'reconnecting' ||
        state === 'offline' ||
        state === 'stopped' ||
        state === 'polling'
      ) {
        degraded = true;
        this.announcement.set(
          state === 'polling' ? 'Live updates limited; refreshing every 30 seconds' : LABELS[state],
        );
      } else if (state === 'live' && degraded) {
        degraded = false;
        this.announcement.set('Live updates resumed');
      }
    });
  }
}
