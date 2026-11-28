import { ChangeDetectionStrategy, Component } from '@angular/core';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { type Capability, FeaturePreviewComponent } from '../placeholder/feature-preview.component';

@Component({
  selector: 'rs-inbox-page',
  imports: [PageHeaderComponent, FeaturePreviewComponent],
  template: `
    <div class="rs-page">
      <rs-page-header
        heading="Inbox"
        description="Every conversation from your support email and chat widget, in one live queue."
      />
      <rs-feature-preview
        heading="Conversations will stream in here"
        description="Once your workspace is set up and a support address or chat widget is connected, new tickets appear in real time. Nothing leaves Resolve without a person approving it."
        [capabilities]="capabilities"
      >
        <div rsBlueprint class="bp bp-fade inbox-bp">
          <div class="bp-row bp-row--spread">
            <div class="bp-row">
              <span class="bp-label">All open</span>
              <span class="bp-label">Assigned to me</span>
              <span class="bp-label">Unassigned</span>
            </div>
            <span class="bp-pill"></span>
          </div>
          <div class="bp-divider"></div>
          <div class="cols">
            <span class="bp-label">Customer</span>
            <span class="bp-label">Subject</span>
            <span class="bp-label col-hide">Priority</span>
            <span class="bp-label col-hide">SLA</span>
          </div>
          @for (row of rows; track $index) {
            <div class="bp-panel cols">
              <span class="bp-row">
                <span class="bp-dot"></span>
                <span class="bp-bar bp-bar--strong" [style.width.%]="row.name"></span>
              </span>
              <span class="subject">
                <span class="bp-bar bp-bar--strong" [style.width.%]="row.subject"></span>
                <span class="bp-bar" [style.width.%]="row.preview"></span>
              </span>
              <span class="bp-pill col-hide"></span>
              <span class="bp-pill col-hide"></span>
            </div>
          }
        </div>
      </rs-feature-preview>
    </div>
  `,
  styles: `
    .inbox-bp {
      min-height: 22rem;
    }
    .cols {
      display: grid;
      grid-template-columns: minmax(7rem, 1fr) minmax(0, 2.4fr) 4rem 4rem;
      align-items: center;
      gap: var(--rs-space-4);
    }
    .cols > .bp-label {
      padding-inline: var(--rs-space-3);
    }
    .subject {
      display: grid;
      gap: var(--rs-space-1-5);
    }
    @media (max-width: 35.99rem) {
      .cols {
        grid-template-columns: minmax(6rem, 1fr) minmax(0, 2fr);
      }
      .col-hide {
        display: none;
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxPageComponent {
  protected readonly capabilities: readonly Capability[] = [
    {
      icon: 'zap',
      title: 'Live queue',
      text: 'New tickets and replies appear within a second, without refreshing.',
    },
    {
      icon: 'sparkles',
      title: 'AI triage',
      text: 'Each ticket arrives with a category, priority, sentiment and a one-line summary.',
    },
    {
      icon: 'timer',
      title: 'SLA targets',
      text: 'First-response and resolution clocks count down per priority, with at-risk flags.',
    },
  ];

  /** Widths (%) for the schematic rows; layout only, not data. */
  protected readonly rows = [
    { name: 62, subject: 70, preview: 92 },
    { name: 48, subject: 54, preview: 80 },
    { name: 70, subject: 66, preview: 88 },
    { name: 55, subject: 48, preview: 74 },
    { name: 64, subject: 60, preview: 84 },
  ];
}
