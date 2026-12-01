import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { BadgeComponent, type BadgeVariant } from './badge.component';
import {
  PRIORITY_STYLES,
  SENTIMENT_STYLES,
  SLA_STYLES,
  STATUS_STYLES,
  type Sentiment,
  type SlaState,
  type TicketPriority,
  type TicketStatus,
} from './ticket-states';

const TEMPLATE = `
  <rs-badge
    [tone]="style().tone"
    [icon]="style().icon"
    [variant]="variant()"
    [attr.title]="style().description"
  >
    {{ text() }}
  </rs-badge>
`;

@Component({
  selector: 'rs-priority-badge',
  imports: [BadgeComponent],
  template: TEMPLATE,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PriorityBadgeComponent {
  readonly value = input.required<TicketPriority>();
  readonly variant = input<BadgeVariant>('soft');
  protected readonly style = computed(() => PRIORITY_STYLES[this.value()]);
  protected readonly text = computed(() => this.style().label);
}

@Component({
  selector: 'rs-status-badge',
  imports: [BadgeComponent],
  template: TEMPLATE,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StatusBadgeComponent {
  readonly value = input.required<TicketStatus>();
  readonly variant = input<BadgeVariant>('soft');
  protected readonly style = computed(() => STATUS_STYLES[this.value()]);
  protected readonly text = computed(() => this.style().label);
}

@Component({
  selector: 'rs-sentiment-badge',
  imports: [BadgeComponent],
  template: TEMPLATE,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SentimentBadgeComponent {
  readonly value = input.required<Sentiment>();
  readonly variant = input<BadgeVariant>('soft');
  protected readonly style = computed(() => SENTIMENT_STYLES[this.value()]);
  protected readonly text = computed(() => this.style().label);
}

/** SLA state, optionally with the caller-formatted time remaining or overdue ("12m left"). */
@Component({
  selector: 'rs-sla-badge',
  imports: [BadgeComponent],
  template: TEMPLATE,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SlaBadgeComponent {
  readonly value = input.required<SlaState>();
  readonly variant = input<BadgeVariant>('soft');
  readonly due = input<string>();
  protected readonly style = computed(() => SLA_STYLES[this.value()]);
  protected readonly text = computed(() => slaBadgeText(this.style().label, this.due()));
}

/**
 * "At risk · 12m left"; the detail is dropped when it only repeats the state ("breached",
 * "met"), so a recorded breach reads "Breached", not "Breached · breached".
 */
export function slaBadgeText(label: string, due: string | undefined): string {
  const detail = due?.trim();
  if (!detail || detail.toLowerCase() === label.toLowerCase()) return label;
  return `${label} · ${detail}`;
}
