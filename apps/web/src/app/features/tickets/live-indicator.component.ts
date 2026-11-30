import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ButtonDirective } from '../../ui/button/button.directive';
import { type LiveState, WorkspaceEvents } from './data/workspace-events';

const LABELS: Record<LiveState, string> = {
  idle: 'Connecting',
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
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
      <span role="status">{{ label() }}</span>
    </span>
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
}
