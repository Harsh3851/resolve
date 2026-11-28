import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { type Capability, FeaturePreviewComponent } from '../placeholder/feature-preview.component';

@Component({
  selector: 'rs-ticket-detail-page',
  imports: [
    RouterLink,
    ButtonDirective,
    IconComponent,
    PageHeaderComponent,
    FeaturePreviewComponent,
  ],
  template: `
    <div class="rs-page rs-page--wide">
      <rs-page-header
        eyebrow="Ticket"
        heading="Ticket view"
        description="The full conversation, an AI-drafted reply for review, and the customer's context side by side."
      >
        <p rsPageMeta class="ref">
          Requested reference <code class="id">{{ id() }}</code>
        </p>
        <a rsPageActions rsButton variant="secondary" routerLink="/inbox">
          <rs-icon name="arrow-left" />
          Back to inbox
        </a>
      </rs-page-header>
      <rs-feature-preview
        heading="Ticket details are not connected yet"
        description="When ticketing is connected, this reference opens the conversation it belongs to. Until then there is nothing to load, so nothing is shown."
        [capabilities]="capabilities"
      >
        <div rsBlueprint class="bp ticket-bp">
          <div class="thread">
            @for (msg of thread; track $index) {
              <div class="bp-panel" [class.out]="msg.out">
                <div class="bp-row">
                  <span class="bp-dot"></span>
                  <span class="bp-bar bp-bar--strong" style="width: 6rem"></span>
                </div>
                <span class="bp-bar" [style.width.%]="msg.a"></span>
                <span class="bp-bar" [style.width.%]="msg.b"></span>
              </div>
            }
            <div class="bp-panel bp-panel--accent">
              <div class="bp-row">
                <span class="bp-label">AI draft · needs approval</span>
              </div>
              <span class="bp-bar bp-bar--accent" style="width: 90%"></span>
              <span class="bp-bar bp-bar--accent" style="width: 76%"></span>
              <div class="bp-row">
                <span class="bp-pill"></span>
                <span class="bp-pill"></span>
              </div>
            </div>
          </div>
          <div class="side">
            @for (field of fields; track field) {
              <div class="bp-row bp-row--spread">
                <span class="bp-label">{{ field }}</span>
                <span class="bp-pill"></span>
              </div>
            }
            <div class="bp-divider"></div>
            <span class="bp-label">Customer</span>
            <div class="bp-row">
              <span class="bp-dot"></span>
              <span class="bp-bar bp-bar--strong" style="width: 50%"></span>
            </div>
          </div>
        </div>
      </rs-feature-preview>
    </div>
  `,
  styles: `
    .ref {
      margin-top: var(--rs-space-2);
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    .id {
      padding: 0.125rem 0.375rem;
      border-radius: var(--rs-radius-xs);
      background: var(--rs-surface-hover);
      color: var(--rs-text);
      word-break: break-all;
    }
    .ticket-bp {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 12rem;
      gap: var(--rs-space-4);
      align-items: start;
    }
    .thread {
      display: grid;
      gap: var(--rs-space-2-5);
    }
    .out {
      margin-inline-start: 12%;
    }
    .side {
      display: grid;
      gap: var(--rs-space-3);
      padding: var(--rs-space-3);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-raised);
    }
    @media (max-width: 47.99rem) {
      .ticket-bp {
        grid-template-columns: minmax(0, 1fr);
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TicketDetailPageComponent {
  /** Route parameter, bound by `withComponentInputBinding`. Rendered as text only. */
  readonly id = input.required<string>();

  protected readonly capabilities: readonly Capability[] = [
    {
      icon: 'messages',
      title: 'One thread',
      text: 'Customer messages, agent replies and internal notes in order, from email or chat.',
    },
    {
      icon: 'sparkles',
      title: 'Drafts with citations',
      text: 'AI replies quote the knowledge passages they rely on. Approve, edit or reject.',
    },
    {
      icon: 'shield-check',
      title: 'Approved actions',
      text: 'Order lookups, escalations and tags are proposed by AI and run only after approval.',
    },
  ];

  protected readonly fields = ['Status', 'Priority', 'Assignee', 'SLA'];
  protected readonly thread = [
    { out: false, a: 92, b: 64 },
    { out: true, a: 86, b: 52 },
  ];
}
