import { ChangeDetectionStrategy, Component, input } from '@angular/core';

let nextCardId = 0;

export type CardVariant = 'outlined' | 'raised' | 'inset';

/**
 * Surface container. Optional heading row (title, description, actions slot via
 * `[rsCardActions]`), body content and an optional footer via `[rsCardFooter]`.
 */
@Component({
  selector: 'rs-card',
  template: `
    @if (heading()) {
      <header class="head">
        <div class="titles">
          @if (headingLevel() === 2) {
            <h2 class="title" [id]="headingId">{{ heading() }}</h2>
          } @else {
            <h3 class="title" [id]="headingId">{{ heading() }}</h3>
          }
          @if (description()) {
            <p class="desc">{{ description() }}</p>
          }
        </div>
        <ng-content select="[rsCardActions]" />
      </header>
    }
    <div class="body"><ng-content /></div>
    <ng-content select="[rsCardFooter]" />
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      min-width: 0;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-lg);
      background: var(--rs-surface-raised);
      box-shadow: var(--rs-highlight);
    }
    :host(.raised) {
      box-shadow: var(--rs-shadow-2), var(--rs-highlight);
    }
    :host(.inset) {
      background: var(--rs-surface-sunken);
      box-shadow: none;
    }
    :host(.pad-none) .body {
      padding: 0;
    }
    :host(.pad-sm) .body {
      padding: var(--rs-space-3);
    }
    .head {
      display: flex;
      align-items: flex-start;
      gap: var(--rs-space-3);
      padding: var(--rs-space-4) var(--rs-space-5) 0;
    }
    .titles {
      flex: 1;
      min-width: 0;
    }
    .title {
      font: var(--rs-text-title-sm);
    }
    .desc {
      margin-top: var(--rs-space-0-5);
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    .body {
      flex: 1;
      padding: var(--rs-space-4) var(--rs-space-5) var(--rs-space-5);
    }
  `,
  host: {
    '[class]': 'variant() + " pad-" + padding()',
    '[attr.role]': 'heading() ? "region" : null',
    '[attr.aria-labelledby]': 'heading() ? headingId : null',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CardComponent {
  readonly heading = input<string>();
  readonly description = input<string>();
  readonly variant = input<CardVariant>('outlined');
  readonly padding = input<'none' | 'sm' | 'md'>('md');
  readonly headingLevel = input<2 | 3>(2);
  protected readonly headingId = `rs-card-${++nextCardId}`;
}
