import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/** A titled section of the design-system gallery, linkable by `#id`. */
@Component({
  selector: 'rs-ds-section',
  template: `
    <header class="head">
      <p class="eyebrow">{{ eyebrow() }}</p>
      <h2 class="title" [id]="sectionId() + '-title'">{{ heading() }}</h2>
      @if (description()) {
        <p class="desc">{{ description() }}</p>
      }
    </header>
    <div class="body"><ng-content /></div>
  `,
  styles: `
    :host {
      display: block;
      scroll-margin-top: calc(var(--rs-topbar-height) + var(--rs-space-4));
      padding-block: var(--rs-space-10);
      border-top: 1px solid var(--rs-border);
      outline: none;
    }
    .eyebrow {
      color: var(--rs-accent-text);
      font: var(--rs-text-overline);
      letter-spacing: var(--rs-tracking-overline);
      text-transform: uppercase;
    }
    .title {
      margin-top: var(--rs-space-1);
      font: var(--rs-text-title-lg);
      letter-spacing: var(--rs-tracking-display);
    }
    .desc {
      max-width: 44rem;
      margin-top: var(--rs-space-1-5);
      color: var(--rs-text-muted);
    }
    .body {
      display: grid;
      gap: var(--rs-space-6);
      margin-top: var(--rs-space-6);
    }
  `,
  host: {
    '[id]': 'sectionId()',
    tabindex: '-1',
    role: 'region',
    '[attr.aria-labelledby]': 'sectionId() + "-title"',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DsSectionComponent {
  readonly sectionId = input.required<string>();
  readonly eyebrow = input.required<string>();
  readonly heading = input.required<string>();
  readonly description = input<string>();
}

/** A labelled specimen: what is shown, and the component(s) on a neutral stage. */
@Component({
  selector: 'rs-ds-specimen',
  template: `
    <div class="meta">
      <h3 class="label">{{ label() }}</h3>
      @if (note()) {
        <p class="note">{{ note() }}</p>
      }
    </div>
    <div class="stage" [class.column]="layout() === 'column'" [class.grid]="layout() === 'grid'">
      <ng-content />
    </div>
  `,
  styles: `
    :host {
      display: grid;
      grid-template-columns: minmax(0, 13rem) minmax(0, 1fr);
      gap: var(--rs-space-6);
    }
    .label {
      font: var(--rs-text-title-sm);
    }
    .note {
      margin-top: var(--rs-space-1);
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    .stage {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--rs-space-3);
      min-width: 0;
      padding: var(--rs-space-5);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-lg);
      background: var(--rs-surface-raised);
    }
    .stage.column {
      flex-direction: column;
      flex-wrap: nowrap;
      align-items: stretch;
    }
    .stage.grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
      align-items: start;
    }
    @media (max-width: 63.99rem) {
      :host {
        grid-template-columns: minmax(0, 1fr);
        gap: var(--rs-space-3);
      }
    }
    @media (max-width: 47.99rem) {
      .stage {
        padding: var(--rs-space-4);
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DsSpecimenComponent {
  readonly label = input.required<string>();
  readonly note = input<string>();
  readonly layout = input<'row' | 'column' | 'grid'>('row');
}
