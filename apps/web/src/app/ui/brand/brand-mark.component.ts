import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/**
 * The Resolve mark: a conversation bubble whose tail resolves into a check stroke.
 * Decorative next to the wordmark; pass `label` when used alone.
 */
@Component({
  selector: 'rs-brand-mark',
  template: `
    <svg
      viewBox="0 0 32 32"
      [attr.width]="size()"
      [attr.height]="size()"
      [attr.role]="label() ? 'img' : null"
      [attr.aria-label]="label() ?? null"
      [attr.aria-hidden]="label() ? null : 'true'"
      focusable="false"
    >
      <rect width="32" height="32" rx="8" class="tile" />
      <path
        class="bubble"
        d="M9 8.5h14a3.5 3.5 0 0 1 3.5 3.5v6a3.5 3.5 0 0 1-3.5 3.5h-7.2L11 25.2V21.5H9A3.5 3.5 0 0 1 5.5 18v-6A3.5 3.5 0 0 1 9 8.5Z"
      />
      <path class="check" d="m11.6 15.2 2.9 2.8 6-6" />
    </svg>
  `,
  styles: `
    :host {
      display: inline-flex;
      flex-shrink: 0;
    }
    .tile {
      fill: var(--rs-accent);
    }
    .bubble {
      fill: var(--rs-text-on-accent);
    }
    .check {
      fill: none;
      stroke: var(--rs-accent);
      stroke-width: 2.4;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BrandMarkComponent {
  readonly size = input(28);
  readonly label = input<string>();
}
