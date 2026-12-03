import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { BrandMarkComponent } from '../../ui/brand/brand-mark.component';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { demoEnabled } from '../demo/demo-flag';
import { type IconName } from '../../ui/icon/icons';
import { LandingArchitectureComponent } from './architecture.component';
import { LandingNavComponent } from './landing-nav.component';
import { ProductShotComponent } from './product-shot.component';

/** The public repository (the footer says "link coming soon" while this is null). */
export const GITHUB_URL: string | null = 'https://github.com/Harsh3851/resolve';

interface Feature {
  readonly icon: IconName;
  readonly title: string;
  readonly text: string;
}

const FEATURES: readonly Feature[] = [
  {
    icon: 'inbox',
    title: 'A live inbox',
    text: 'Email and chat land in one queue that updates as it happens. Saved views, bulk actions with undo, SLA timers and keyboard shortcuts.',
  },
  {
    icon: 'sparkles',
    title: 'Cited AI drafts, human approval',
    text: 'Every sentence of a draft points to a passage in your knowledge base. Unsupported claims are held back, and nothing is sent until an agent approves.',
  },
  {
    icon: 'book-open',
    title: 'Knowledge base',
    text: 'Write or upload articles; they are indexed live for retrieval. Citations open the exact passage, and only public articles reach customers.',
  },
  {
    icon: 'messages',
    title: 'Chat widget',
    text: 'One script tag adds live chat to your site, with allowed origins, signed visitor identity and a live preview.',
  },
  {
    icon: 'webhook',
    title: 'Webhooks and analytics',
    text: 'Signed webhooks with retries and a delivery log, daily rollups, CSAT surveys and CSV exports.',
  },
  {
    icon: 'shield-check',
    title: 'Safe by default',
    text: 'Personal data masked before AI calls, prompt-injection detection, unverified senders flagged, and a per-workspace AI budget.',
  },
];

interface Step {
  readonly title: string;
  readonly text: string;
}

const STEPS: readonly Step[] = [
  {
    title: 'A message arrives',
    text: 'By email or the chat widget. Sender checks run first, and the ticket appears live for the whole team.',
  },
  {
    title: 'AI triages it',
    text: 'Category, priority, sentiment and language, each with the model’s own estimate and a reason you can correct.',
  },
  {
    title: 'A cited reply is drafted',
    text: 'Relevant passages are retrieved from your knowledge base; every sentence must cite one or it is held back.',
  },
  {
    title: 'An agent approves',
    text: 'Review the held-back items, edit if needed and send. Approvals, edits and rejections feed the analytics.',
  },
];

const STACK: readonly string[] = [
  'Angular 19 + Signals',
  'Node.js + Express',
  'MySQL',
  'MongoDB',
  'RAG with citations',
  'Provider fallback',
  'Server-Sent Events',
  'AI evals in CI',
];

/**
 * Public landing page at `/` for signed-out visitors (signed-in people go to the inbox). Lazy
 * loaded, so it adds nothing to the app's initial bundle. The product pictures are built from
 * the app's own components with sample data: no stock art, testimonials or invented numbers.
 */
@Component({
  selector: 'rs-landing-page',
  imports: [
    RouterLink,
    BrandMarkComponent,
    ButtonDirective,
    CalloutComponent,
    IconComponent,
    LandingArchitectureComponent,
    LandingNavComponent,
    ProductShotComponent,
  ],
  templateUrl: './landing.page.html',
  styleUrl: './landing.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LandingPageComponent {
  protected readonly features = FEATURES;
  protected readonly steps = STEPS;
  protected readonly stack = STACK;
  protected readonly githubUrl = GITHUB_URL;
  /**
   * The demo CTAs show only where the live demo is switched on (web flag). The API exposes no
   * demo availability, so with the flag off the landing page never links to a demo that would
   * not open.
   */
  protected readonly demo = demoEnabled();
  /** Arrived here right after deleting the account (Settings > Account and security). */
  protected readonly accountDeleted = signal(
    inject(ActivatedRoute).snapshot.queryParamMap.get('account') === 'deleted',
  );
  protected readonly year = new Date().getFullYear();
}
