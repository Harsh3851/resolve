import { ChangeDetectionStrategy, Component } from '@angular/core';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';

interface Layer {
  readonly title: string;
  readonly icon: IconName;
  readonly items: readonly { readonly name: string; readonly detail: string }[];
}

const LAYERS: readonly Layer[] = [
  {
    title: 'Clients',
    icon: 'monitor',
    items: [
      { name: 'Agent app', detail: 'Angular 19, standalone components, Signals, OnPush' },
      { name: 'Chat widget', detail: 'Embeddable script with signed visitor identity' },
      { name: 'Email', detail: 'Inbound webhooks and IMAP, SPF/DKIM/DMARC checks' },
    ],
  },
  {
    title: 'API',
    icon: 'workflow',
    items: [
      { name: 'Node.js + Express', detail: 'Typed contracts shared with the web app (zod)' },
      { name: 'Realtime', detail: 'Server-Sent Events with Last-Event-ID replay' },
      { name: 'Jobs', detail: 'Durable queue: mail, webhooks, triage, indexing' },
    ],
  },
  {
    title: 'Data and AI',
    icon: 'layers',
    items: [
      { name: 'MySQL', detail: 'Identity, workspaces, settings, audit' },
      { name: 'MongoDB', detail: 'Tickets, messages, knowledge chunks, events' },
      { name: 'RAG with citations', detail: 'Hybrid retrieval; every sentence checked' },
      { name: 'Provider fallback', detail: 'Groq first, opt-in fallbacks, circuit breaker' },
    ],
  },
];

/** Architecture overview for the landing page: three layers, read top to bottom. */
@Component({
  selector: 'rs-landing-architecture',
  imports: [IconComponent],
  template: `
    <ol class="layers" role="list">
      @for (layer of layers; track layer.title; let last = $last) {
        <li class="layer">
          <h3 class="layer-title"><rs-icon [name]="layer.icon" [size]="16" /> {{ layer.title }}</h3>
          <ul class="items" role="list">
            @for (item of layer.items; track item.name) {
              <li class="item">
                <strong>{{ item.name }}</strong>
                <span>{{ item.detail }}</span>
              </li>
            }
          </ul>
          @if (!last) {
            <span class="flow" aria-hidden="true"><rs-icon name="arrow-down" [size]="16" /></span>
          }
        </li>
      }
    </ol>
    <p class="ci">
      <rs-icon name="list-checks" [size]="16" />
      <span
        >Continuous integration runs unit, integration and end-to-end suites plus AI evals (triage,
        cited drafts, prompt injection) against committed baselines, so a model or prompt change
        that lowers quality fails the build.</span
      >
    </p>
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--rs-space-4);
    }
    .layers {
      display: grid;
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
    }
    .layer {
      position: relative;
      display: grid;
      grid-template-columns: 9rem minmax(0, 1fr);
      gap: var(--rs-space-4);
      align-items: start;
      padding: var(--rs-space-4);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-lg);
      background: var(--rs-surface-raised);
    }
    .layer-title {
      display: flex;
      align-items: center;
      gap: var(--rs-space-2);
      margin: 0;
      font: var(--rs-text-body-strong);
    }
    .items {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
    }
    .item {
      display: grid;
      gap: 2px;
      padding: var(--rs-space-2) var(--rs-space-3);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-sunken);
      font: var(--rs-text-body-sm);
      span {
        color: var(--rs-text-muted);
      }
    }
    .flow {
      position: absolute;
      bottom: -14px;
      left: 50%;
      z-index: 1;
      display: grid;
      place-items: center;
      width: 24px;
      height: 24px;
      margin-left: -12px;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-full);
      background: var(--rs-surface-base);
      color: var(--rs-text-muted);
    }
    .ci {
      display: flex;
      gap: var(--rs-space-2);
      align-items: flex-start;
      margin: 0;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    @media (max-width: 640px) {
      .layer {
        grid-template-columns: minmax(0, 1fr);
        gap: var(--rs-space-2);
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LandingArchitectureComponent {
  protected readonly layers = LAYERS;
}
