import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { AI_HANDOVER_REASON_LABELS, type AiChatSummary } from '@resolve/shared';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import { type IconName } from '../../ui/icon/icons';

interface AiBadge {
  readonly label: string;
  readonly tone: BadgeTone;
  readonly icon: IconName;
  /** Extra detail (the handover reason), shown as a tooltip and read by screen readers. */
  readonly detail: string | null;
}

/** Badge text for an AI-first widget chat (ADR-0019); null for every other ticket. */
export function aiChatBadge(aiChat: AiChatSummary | null): AiBadge | null {
  switch (aiChat?.state) {
    case 'ai_active':
      return { label: 'AI handling', tone: 'accent', icon: 'sparkles', detail: null };
    case 'handed_over':
      return {
        label: 'AI handover',
        tone: 'warning',
        icon: 'sparkles',
        detail: aiChat.handoverReason ? AI_HANDOVER_REASON_LABELS[aiChat.handoverReason] : null,
      };
    case 'ai_resolved':
      return {
        label: 'Resolved by AI',
        tone: 'success',
        icon: 'circle-check',
        detail:
          aiChat.resolvedBy === 'visitor_confirmed'
            ? 'Confirmed by the customer'
            : aiChat.resolvedBy === 'assumed_idle'
              ? 'No reply after the answer'
              : null,
      };
    default:
      return null;
  }
}

/** "AI handover" / "Resolved by AI" / "AI handling" chip for list rows and the ticket header. */
@Component({
  selector: 'rs-ai-chat-badge',
  imports: [BadgeComponent],
  template: `
    @if (badge(); as b) {
      <rs-badge
        [tone]="b.tone"
        [icon]="b.icon"
        [size]="size()"
        [attr.title]="b.detail"
        data-testid="ai-chat-badge"
        >{{ b.label }}
        @if (b.detail) {
          <span class="rs-visually-hidden">: {{ b.detail }}</span>
        }
      </rs-badge>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiChatBadgeComponent {
  readonly aiChat = input.required<AiChatSummary | null>();
  readonly size = input<'sm' | 'md'>('sm');
  protected readonly badge = computed(() => aiChatBadge(this.aiChat()));
}
