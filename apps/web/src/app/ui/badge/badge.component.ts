import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';

export type BadgeTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'orange' | 'danger';
export type BadgeVariant = 'soft' | 'outline' | 'solid';

/**
 * Compact label for state and metadata. Colour is never the only signal: every badge has a
 * text label, and status badges add a distinct icon or dot shape.
 */
@Component({
  selector: 'rs-badge',
  imports: [IconComponent],
  template: `
    @if (icon(); as name) {
      <rs-icon [name]="name" [size]="12" [strokeWidth]="2.25" />
    } @else if (dot()) {
      <span class="dot" aria-hidden="true"></span>
    }
    <span class="label"><ng-content /></span>
  `,
  styles: `
    :host {
      --_fg: var(--rs-neutral-fg);
      --_bg: var(--rs-neutral-bg);
      --_border: var(--rs-neutral-border);

      display: inline-flex;
      align-items: center;
      gap: 0.3125rem;
      height: 1.375rem;
      max-width: 100%;
      padding: 0 0.4375rem;
      border: 1px solid transparent;
      border-radius: var(--rs-radius-sm);
      background: var(--_bg);
      color: var(--_fg);
      font: var(--rs-text-caption);
      white-space: nowrap;
      vertical-align: middle;
    }
    :host(.size-sm) {
      height: 1.125rem;
      padding: 0 0.3125rem;
      font-size: 0.6875rem;
    }
    :host(.variant-outline) {
      background: transparent;
      border-color: var(--_border);
    }
    :host(.variant-solid) {
      background: var(--_fg);
      color: var(--rs-surface-raised);
    }
    :host(.tone-accent) {
      --_fg: var(--rs-accent-text);
      --_bg: var(--rs-accent-soft);
      --_border: var(--rs-accent-border);
    }
    :host(.tone-info) {
      --_fg: var(--rs-info-fg);
      --_bg: var(--rs-info-bg);
      --_border: var(--rs-info-border);
    }
    :host(.tone-success) {
      --_fg: var(--rs-success-fg);
      --_bg: var(--rs-success-bg);
      --_border: var(--rs-success-border);
    }
    :host(.tone-warning) {
      --_fg: var(--rs-warning-fg);
      --_bg: var(--rs-warning-bg);
      --_border: var(--rs-warning-border);
    }
    :host(.tone-orange) {
      --_fg: var(--rs-orange-fg);
      --_bg: var(--rs-orange-bg);
      --_border: var(--rs-orange-border);
    }
    :host(.tone-danger) {
      --_fg: var(--rs-danger-fg);
      --_bg: var(--rs-danger-bg);
      --_border: var(--rs-danger-border);
    }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
    }
    .label {
      overflow: hidden;
      text-overflow: ellipsis;
    }
  `,
  host: {
    '[class]': '"tone-" + tone() + " variant-" + variant() + " size-" + size()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BadgeComponent {
  readonly tone = input<BadgeTone>('neutral');
  readonly variant = input<BadgeVariant>('soft');
  readonly size = input<'sm' | 'md'>('md');
  readonly icon = input<IconName>();
  readonly dot = input(false);
}
