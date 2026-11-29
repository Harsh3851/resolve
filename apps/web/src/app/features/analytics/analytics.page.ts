import { ChangeDetectionStrategy, Component } from '@angular/core';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';

interface Kpi {
  readonly label: string;
  readonly icon: IconName;
  readonly definition: string;
}

/**
 * Analytics before data exists: the dashboard frame with every metric defined, values shown as
 * "No data yet" and an empty chart. Definitions follow docs/ARCHITECTURE.md section 11.
 */
@Component({
  selector: 'rs-analytics-page',
  imports: [BadgeComponent, IconComponent, PageHeaderComponent],
  template: `
    <div class="rs-page rs-page--wide">
      <rs-page-header
        heading="Analytics"
        description="How fast your team responds, how much AI helps, and how customers feel about it."
      >
        <rs-badge rsPageActions [dot]="true">Not connected yet</rs-badge>
      </rs-page-header>

      <ul class="kpis" role="list">
        @for (kpi of kpis; track kpi.label) {
          <li class="kpi">
            <span class="kpi-label"><rs-icon [name]="kpi.icon" [size]="14" />{{ kpi.label }}</span>
            <span class="kpi-value">No data yet</span>
            <span class="kpi-def">{{ kpi.definition }}</span>
          </li>
        }
      </ul>

      <div class="grid">
        <section class="panel chart" aria-labelledby="volume-title">
          <header class="panel-head">
            <h2 id="volume-title">Ticket volume</h2>
            <span class="muted">By channel, per day</span>
          </header>
          <div class="plot">
            <div class="axis" aria-hidden="true">
              @for (line of gridlines; track line) {
                <span></span>
              }
            </div>
            <div class="empty">
              <rs-icon name="chart-column" [size]="20" />
              <p class="empty-title">Reports appear once tickets flow</p>
              <p class="muted">Metrics roll up nightly from your workspace's own tickets.</p>
            </div>
          </div>
        </section>

        <section class="panel" aria-labelledby="measured-title">
          <header class="panel-head">
            <h2 id="measured-title">What is measured</h2>
          </header>
          <dl class="defs">
            @for (d of measures; track d.term) {
              <div>
                <dt>{{ d.term }}</dt>
                <dd>{{ d.text }}</dd>
              </div>
            }
          </dl>
        </section>
      </div>
    </div>
  `,
  styleUrl: './analytics.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AnalyticsPageComponent {
  protected readonly gridlines = [0, 1, 2, 3, 4];
  protected readonly kpis: readonly Kpi[] = [
    { label: 'First response', icon: 'clock', definition: 'Median time to the first reply' },
    { label: 'Resolution time', icon: 'circle-check', definition: 'Median and p90 to resolved' },
    { label: 'AI-handled share', icon: 'sparkles', definition: 'Resolved with an approved draft' },
    { label: 'CSAT', icon: 'gauge', definition: 'Average rating, 1 to 5' },
  ];
  protected readonly measures = [
    {
      term: 'Draft outcomes',
      text: 'Accepted as-is, edited or rejected, with the mean edit ratio.',
    },
    {
      term: 'SLA breach rate',
      text: 'Share of tickets that missed their first-response or resolution target.',
    },
    { term: 'Volume', text: 'Tickets by channel (email, chat) and by category.' },
    {
      term: 'Customer satisfaction',
      text: 'One rating per ticket, from the email link or the widget.',
    },
  ];
}
