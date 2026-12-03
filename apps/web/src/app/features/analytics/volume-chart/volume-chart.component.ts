import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { TICKET_CHANNELS, type TicketChannel } from '@resolve/shared';
import { CHANNEL_LABELS } from '../../inbox/inbox-filters.component';
import { type VolumeBucket, niceMax } from '../data/analytics-view';

/**
 * Tickets created per day (or week) as stacked bars by channel, with the same numbers as a
 * table for screen readers and exact reading. The chart itself is aria-hidden.
 */
@Component({
  selector: 'rs-volume-chart',
  template: `
    <ul class="legend" role="list" aria-label="Channels">
      @for (c of channels; track c; let i = $index) {
        <li>
          <span class="swatch" [attr.data-series]="i + 1"></span>{{ labels[c] }}
          {{ (totals()[c] ?? 0).toLocaleString('en-IN') }}
        </li>
      }
    </ul>
    <div class="plot" aria-hidden="true">
      <div class="axis">
        @for (g of gridlines(); track $index) {
          <span
            ><em>{{ g }}</em></span
          >
        }
      </div>
      <div class="bars" [style.--bars]="buckets().length">
        @for (b of buckets(); track b.start) {
          <div class="bar" [title]="title(b)">
            <div class="stack" [style.height.%]="pct(b.total)">
              @for (c of channels; track c; let i = $index) {
                @if (b.byChannel[c] > 0) {
                  <span
                    class="seg"
                    [attr.data-series]="i + 1"
                    [style.flex-grow]="b.byChannel[c]"
                  ></span>
                }
              }
            </div>
          </div>
        }
      </div>
    </div>
    <div class="x-labels" aria-hidden="true">
      <span>{{ buckets()[0]?.label }}</span>
      <span>{{ buckets().at(-1)?.label }}</span>
    </div>
    <details class="table-view">
      <summary>Show as a table</summary>
      <div class="table-wrap" tabindex="0" role="region" [attr.aria-label]="tableName()">
        <table>
          <caption class="rs-visually-hidden">
            {{
              tableName()
            }}
            by channel
          </caption>
          <thead>
            <tr>
              <th scope="col">{{ weekly() ? 'Week starting' : 'Day' }}</th>
              @for (c of channels; track c) {
                <th scope="col">{{ labels[c] }}</th>
              }
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            @for (b of buckets(); track b.start) {
              @if (b.total > 0) {
                <tr>
                  <th scope="row">{{ b.label }}</th>
                  @for (c of channels; track c) {
                    <td>{{ b.byChannel[c] }}</td>
                  }
                  <td>{{ b.total }}</td>
                </tr>
              }
            }
          </tbody>
        </table>
      </div>
    </details>
  `,
  styleUrl: './volume-chart.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VolumeChartComponent {
  readonly buckets = input.required<readonly VolumeBucket[]>();
  readonly weekly = input(false);
  /** Range totals per channel, for the legend. */
  readonly totals = input.required<Partial<Record<TicketChannel, number>>>();

  protected readonly channels = TICKET_CHANNELS;
  protected readonly labels = CHANNEL_LABELS;
  protected readonly max = computed(() =>
    niceMax(Math.max(0, ...this.buckets().map((b) => b.total))),
  );
  protected readonly gridlines = computed(() => [this.max(), this.max() / 2, 0]);
  protected readonly tableName = computed(
    () => `Tickets created per ${this.weekly() ? 'week' : 'day'}`,
  );

  protected pct(value: number): number {
    const max = this.max();
    return max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  }

  protected title(b: VolumeBucket): string {
    const parts = this.channels
      .filter((c) => b.byChannel[c] > 0)
      .map((c) => `${CHANNEL_LABELS[c]} ${b.byChannel[c]}`);
    const count = `${b.total} ${b.total === 1 ? 'ticket' : 'tickets'}`;
    return `${b.label}: ${count}${parts.length ? ` (${parts.join(', ')})` : ''}`;
  }
}
