import { ChangeDetectionStrategy, Component } from '@angular/core';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { type Capability, FeaturePreviewComponent } from '../placeholder/feature-preview.component';

@Component({
  selector: 'rs-analytics-page',
  imports: [PageHeaderComponent, FeaturePreviewComponent],
  template: `
    <div class="rs-page">
      <rs-page-header
        heading="Analytics"
        description="How fast your team responds, how much AI helps, and how customers feel about it."
      />
      <rs-feature-preview
        heading="Reports appear once tickets flow"
        description="Metrics are rolled up daily from your workspace's own tickets. Until there is real activity, there is nothing honest to chart."
        [capabilities]="capabilities"
      >
        <div rsBlueprint class="bp an-bp">
          <div class="tiles">
            @for (kpi of kpis; track kpi) {
              <div class="bp-panel">
                <span class="bp-label">{{ kpi }}</span>
                <span class="bp-bar bp-bar--strong" style="width: 45%; height: 0.875rem"></span>
              </div>
            }
          </div>
          <div class="bp-panel chart">
            <div class="bp-row bp-row--spread">
              <span class="bp-label">Tickets over time</span>
              <span class="bp-pill"></span>
            </div>
            <div class="plot">
              @for (h of columns; track $index) {
                <span class="col" [style.height.%]="h"></span>
              }
            </div>
          </div>
        </div>
      </rs-feature-preview>
    </div>
  `,
  styles: `
    .tiles {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--rs-space-2-5);
    }
    .chart {
      gap: var(--rs-space-4);
    }
    .plot {
      display: flex;
      align-items: flex-end;
      gap: 6px;
      height: 9rem;
      padding-top: var(--rs-space-2);
      border-bottom: 1px solid var(--rs-border);
      background-image: linear-gradient(var(--rs-border) 1px, transparent 1px);
      background-size: 100% 25%;
    }
    .col {
      flex: 1;
      border-radius: 3px 3px 0 0;
      background: var(--rs-skeleton);
    }
    @media (min-width: 90rem) {
      .tiles {
        grid-template-columns: repeat(4, minmax(0, 1fr));
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AnalyticsPageComponent {
  protected readonly kpis = ['First response', 'Resolution time', 'AI-handled share', 'CSAT'];
  /** Schematic column heights (%): a layout sketch with no values or axis, not data. */
  protected readonly columns = [30, 42, 38, 55, 48, 62, 58, 70, 52, 66, 74, 60, 68, 80];
  protected readonly capabilities: readonly Capability[] = [
    {
      icon: 'clock',
      title: 'Response and resolution',
      text: 'Median and p90 first-response and resolution times, by channel and category.',
    },
    {
      icon: 'sparkles',
      title: 'AI impact',
      text: 'Share of tickets resolved with an approved draft, and how often drafts are edited.',
    },
    {
      icon: 'gauge',
      title: 'Quality',
      text: 'Customer satisfaction (1 to 5) and SLA breach rate over time.',
    },
  ];
}
