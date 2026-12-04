import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';

/** Three 600 ms pulses. */
export const NAV_PULSE_MS = 1_800;

/**
 * The Inbox's red dot (ADR-0024): the unread notification count, or a plain dot on the
 * collapsed rail. It pulses three times (1.8 s) when something new arrives, never on load or
 * reload, and not at all with reduced motion.
 */
@Component({
  selector: 'rs-nav-alert',
  template: `
    <!-- Re-created per arrival so the animation restarts. -->
    @for (key of [pulse()]; track key) {
      @if (unread() > 0) {
        <span class="alert" [class.pulse]="pulsing()" data-testid="nav-alert">
          @if (!collapsed()) {
            <span aria-hidden="true">{{ label() }}</span>
          }
          <span class="rs-visually-hidden">, {{ unread() }} unread notifications</span>
        </span>
      }
    }
  `,
  styles: `
    :host {
      display: inline-flex;
      flex-shrink: 0;
    }
    :host(.rail) {
      position: absolute;
      top: 0.25rem;
      inset-inline-end: 0.25rem;
    }
    .alert {
      min-width: 1.25rem;
      padding: 0 0.375rem;
      border-radius: var(--rs-radius-full);
      background: var(--rs-danger-solid);
      color: #fff;
      font: var(--rs-text-caption);
      font-weight: 600;
      text-align: center;
      font-variant-numeric: tabular-nums;
    }
    :host(.rail) .alert {
      min-width: 0;
      width: 0.5rem;
      height: 0.5rem;
      padding: 0;
      box-shadow: 0 0 0 2px var(--rs-sidebar);
    }
    .pulse {
      animation: rs-nav-pulse 600ms var(--rs-ease-out) 3;
    }
    @keyframes rs-nav-pulse {
      from {
        box-shadow: 0 0 0 0 color-mix(in srgb, var(--rs-danger-solid) 60%, transparent);
      }
      to {
        box-shadow: 0 0 0 0.5rem transparent;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .pulse {
        animation: none;
      }
    }
  `,
  host: { '[class.rail]': 'collapsed()' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NavAlertComponent {
  readonly unread = input.required<number>();
  /** Changes on each real arrival. */
  readonly pulse = input.required<number>();
  readonly collapsed = input(false);

  /** True for the 1.8 s after an arrival (the key's first value is the page load, not one). */
  protected readonly pulsing = signal(false);

  protected readonly label = computed(() => {
    const n = this.unread();
    return n > 99 ? '99+' : String(n);
  });

  constructor() {
    let first: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    effect(() => {
      const key = this.pulse();
      if (first === null) {
        first = key;
        return;
      }
      if (key === first) return;
      first = key;
      this.pulsing.set(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        this.pulsing.set(false);
      }, NAV_PULSE_MS);
    });
    inject(DestroyRef).onDestroy(() => {
      if (timer) clearTimeout(timer);
    });
  }
}
