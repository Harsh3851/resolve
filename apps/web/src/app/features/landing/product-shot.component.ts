import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { type TicketPriority, type TicketStatus } from '@resolve/shared';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import {
  PriorityBadgeComponent,
  StatusBadgeComponent,
} from '../../ui/badge/state-badges.component';
import { IconComponent } from '../../ui/icon/icon.component';

interface ShotTicket {
  readonly number: number;
  readonly subject: string;
  readonly customer: string;
  readonly status: TicketStatus;
  readonly priority: TicketPriority;
  readonly time: string;
  readonly fresh?: boolean;
}

/** Sample rows: illustrative only (no real customers, no metrics). */
const TICKETS: readonly ShotTicket[] = [
  {
    number: 1042,
    subject: 'Refund for my annual plan',
    customer: 'Priya Nair',
    status: 'open',
    priority: 'high',
    time: 'now',
    fresh: true,
  },
  {
    number: 1041,
    subject: 'Password reset link loops back',
    customer: 'Tomás Ruiz',
    status: 'open',
    priority: 'urgent',
    time: '4m',
  },
  {
    number: 1039,
    subject: 'Cannot export invoices to CSV',
    customer: 'Mei Chen',
    status: 'pending',
    priority: 'normal',
    time: '22m',
  },
];

/**
 * Product illustration for the landing page, assembled from the app's real badges, avatars
 * and icons with sample data. It is a picture (role="img"), not a working control: nothing
 * inside is focusable. The animation stops under prefers-reduced-motion.
 */
@Component({
  selector: 'rs-product-shot',
  imports: [AvatarComponent, IconComponent, PriorityBadgeComponent, StatusBadgeComponent],
  template: `
    <div
      class="frame"
      role="img"
      aria-label="Resolve showing a live inbox and an AI draft with numbered citations, one unsupported sentence held back for review"
    >
      <div class="chrome" aria-hidden="true">
        <span></span><span></span><span></span>
        <p class="url">app · Inbox</p>
      </div>
      <div class="body" aria-hidden="true" [class.compact]="variant() === 'compact'">
        <section class="inbox">
          <header class="pane-head">
            <strong>Open</strong>
            <span class="live"><i></i> Live</span>
          </header>
          @for (t of tickets; track t.number) {
            <div class="row" [class.fresh]="t.fresh" [class.current]="t.fresh">
              <rs-avatar [name]="t.customer" [size]="24" />
              <div class="row-main">
                <span class="subject">{{ t.subject }}</span>
                <span class="meta">#{{ t.number }} · {{ t.customer }}</span>
              </div>
              <div class="row-side">
                <rs-priority-badge [value]="t.priority" />
                <span class="time">{{ t.time }}</span>
              </div>
            </div>
          }
        </section>
        <section class="draft">
          <header class="pane-head">
            <strong><rs-icon name="sparkles" [size]="14" /> AI draft</strong>
            <rs-status-badge value="open" />
          </header>
          <div class="triage">
            <span class="chip">billing</span><span class="chip">refund</span
            ><span class="chip muted">sentiment: neutral</span>
          </div>
          <p class="line l1">Hi Priya,</p>
          <p class="line l2">
            Annual plans can be refunded in full within 14 days of the first payment<span
              class="cite"
              >1</span
            >.
          </p>
          <p class="line l3">
            Open Billing, choose your plan and select Request refund<span class="cite">2</span>.
          </p>
          <div class="held line l4">
            <span class="box"><rs-icon name="check" [size]="11" /></span>
            <span
              ><strong>Held back:</strong> We will also refund your shipping costs. (no
              source)</span
            >
          </div>
          <div class="actions line l5">
            <span class="btn primary">Approve and send</span>
            <span class="btn">Edit</span>
            <span class="sources">Sources: Refund policy · Billing guide</span>
          </div>
        </section>
      </div>
    </div>
  `,
  styleUrl: './product-shot.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProductShotComponent {
  readonly variant = input<'full' | 'compact'>('full');
  protected readonly tickets = TICKETS;
}
