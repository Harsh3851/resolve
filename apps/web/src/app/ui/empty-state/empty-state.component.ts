import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';

/** Explains why a view is empty and what to do next. Actions are projected. */
@Component({
  selector: 'rs-empty-state',
  imports: [IconComponent],
  template: `
    <div class="glyph" aria-hidden="true">
      <rs-icon [name]="icon()" [size]="size() === 'sm' ? 18 : 22" />
    </div>
    @switch (headingLevel()) {
      @case (1) {
        <h1 class="title">{{ heading() }}</h1>
      }
      @case (3) {
        <h3 class="title">{{ heading() }}</h3>
      }
      @default {
        <h2 class="title">{{ heading() }}</h2>
      }
    }
    @if (description()) {
      <p class="desc">{{ description() }}</p>
    }
    <div class="actions"><ng-content /></div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--rs-space-2);
      max-width: 26rem;
      margin-inline: auto;
      padding: var(--rs-space-10) var(--rs-space-4);
      text-align: center;
    }
    :host(.sm) {
      padding: var(--rs-space-6) var(--rs-space-4);
    }
    .glyph {
      display: grid;
      place-items: center;
      width: 2.75rem;
      height: 2.75rem;
      margin-bottom: var(--rs-space-2);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-lg);
      background: var(--rs-surface-raised);
      color: var(--rs-text-muted);
      box-shadow: var(--rs-shadow-1), var(--rs-highlight);
    }
    :host(.sm) .glyph {
      width: 2.25rem;
      height: 2.25rem;
    }
    .title {
      font: var(--rs-text-title);
    }
    :host(.sm) .title {
      font: var(--rs-text-title-sm);
    }
    .desc {
      color: var(--rs-text-muted);
      text-wrap: pretty;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: var(--rs-space-2);
      margin-top: var(--rs-space-2);
    }
    .actions:empty {
      display: none;
    }
  `,
  host: { '[class.sm]': 'size() === "sm"' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EmptyStateComponent {
  readonly icon = input<IconName>('inbox');
  readonly heading = input.required<string>();
  readonly description = input<string>();
  readonly size = input<'sm' | 'md'>('md');
  /** Use 1 when the empty state is the whole page (for example the 404 page). */
  readonly headingLevel = input<1 | 2 | 3>(2);
}
