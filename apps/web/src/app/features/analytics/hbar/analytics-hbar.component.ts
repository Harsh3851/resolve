import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/**
 * One labelled horizontal bar row (label, track, value) of the Analytics panels. The host is
 * the grid row, so it can sit in a list item or a plain container.
 */
@Component({
  selector: 'rs-analytics-hbar',
  template: `
    <span class="label">{{ label() }}</span>
    <span class="track" aria-hidden="true"
      ><span class="fill" [class.seq]="seq()" [style.width.%]="percent()"></span
    ></span>
    <span class="value">{{ value() }}</span>
  `,
  styles: `
    :host {
      display: grid;
      grid-template-columns: minmax(5.5rem, auto) minmax(0, 1fr) minmax(3rem, auto);
      gap: var(--rs-space-3);
      align-items: center;
      font: var(--rs-text-body-sm);
    }
    .label {
      color: var(--rs-text);
    }
    .track {
      height: 0.5rem;
      overflow: hidden;
      border-radius: var(--rs-radius-full);
      background: var(--rs-surface-sunken);
    }
    .fill {
      display: block;
      height: 100%;
      border-radius: inherit;
      background: var(--rs-accent);
    }
    .fill.seq {
      background: var(--rs-chart-seq);
    }
    .value {
      color: var(--rs-text-muted);
      font-variant-numeric: tabular-nums;
      text-align: right;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AnalyticsHbarComponent {
  readonly label = input.required<string>();
  /** Bar length, 0-100. */
  readonly percent = input.required<number>();
  readonly value = input.required<string | number>();
  /** Sequential (count) colour instead of the accent (rates). */
  readonly seq = input(false);
}
