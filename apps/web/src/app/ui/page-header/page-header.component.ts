import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/** Top of every page: optional eyebrow, the page's single h1, description and actions. */
@Component({
  selector: 'rs-page-header',
  template: `
    <div class="main">
      @if (eyebrow()) {
        <p class="eyebrow">{{ eyebrow() }}</p>
      }
      @if (headingLevel() === 1) {
        <h1 class="title">{{ heading() }}</h1>
      } @else {
        <h2 class="title">{{ heading() }}</h2>
      }
      @if (description()) {
        <p class="desc">{{ description() }}</p>
      }
      <ng-content select="[rsPageMeta]" />
    </div>
    <div class="actions"><ng-content select="[rsPageActions]" /></div>
  `,
  styles: `
    :host {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      justify-content: space-between;
      gap: var(--rs-space-3) var(--rs-space-6);
      padding-bottom: var(--rs-space-5);
    }
    .main {
      flex: 1 1 22rem;
      min-width: 0;
    }
    .eyebrow {
      margin-bottom: var(--rs-space-1);
      color: var(--rs-text-subtle);
      font: var(--rs-text-overline);
      letter-spacing: var(--rs-tracking-overline);
      text-transform: uppercase;
    }
    .title {
      font: var(--rs-text-title-lg);
      letter-spacing: var(--rs-tracking-display);
    }
    .desc {
      max-width: 42rem;
      margin-top: var(--rs-space-1);
      color: var(--rs-text-muted);
      text-wrap: pretty;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: var(--rs-space-2);
    }
    .actions:empty {
      display: none;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PageHeaderComponent {
  readonly heading = input.required<string>();
  readonly description = input<string>();
  readonly eyebrow = input<string>();
  /** 1 for real pages; 2 only when showcasing the component inside another page. */
  readonly headingLevel = input<1 | 2>(1);
}
