import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { IconComponent } from '../../../ui/icon/icon.component';
import { type IconName } from '../../../ui/icon/icons';
import { SkeletonComponent } from '../../../ui/skeleton/skeleton.component';

export interface Kpi {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly value: string;
  readonly detail: string;
}

/** The KPI cards of the Analytics page (six skeleton cards while `kpis` is null). */
@Component({
  selector: 'rs-analytics-kpis',
  imports: [IconComponent, SkeletonComponent],
  template: `
    @let list = kpis();
    @if (list) {
      <ul class="kpis" role="list" data-testid="analytics-kpis">
        @for (k of list; track k.id) {
          <li class="kpi" [attr.data-kpi]="k.id">
            <span class="kpi-label"><rs-icon [name]="k.icon" [size]="14" />{{ k.label }}</span>
            <span class="kpi-value">{{ k.value }}</span>
            <span class="kpi-def">{{ k.detail }}</span>
          </li>
        }
      </ul>
      <p class="kpi-note" data-testid="analytics-approx">
        Medians and p90 times are approximate: they are counted in time bands, not to the second.
      </p>
    } @else {
      <ul class="kpis" role="list">
        @for (i of [1, 2, 3, 4, 5, 6]; track i) {
          <li class="kpi"><rs-skeleton [lines]="3" /></li>
        }
      </ul>
    }
  `,
  styleUrl: './analytics-kpis.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AnalyticsKpisComponent {
  readonly kpis = input<readonly Kpi[] | null>(null);
}
