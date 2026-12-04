import { Injectable, inject } from '@angular/core';
import { AI_HANDOVER_REASON_LABELS, type SseEventData } from '@resolve/shared';
import { ToastService } from '../../../ui/toast/toast.service';

export type AiHandoverEvent = SseEventData<'ai.chat.handover'>;

/** Replayed events (reconnect with Last-Event-ID) must not toast twice. */
const SEEN_LIMIT = 200;

/** "Chat #42 handed over by AI" and the reason label, for the snackbar and tests. */
export function handoverText(event: Pick<AiHandoverEvent, 'number' | 'reason'>): {
  title: string;
  description: string;
} {
  return {
    title: `Chat #${event.number} handed over by AI`,
    description: AI_HANDOVER_REASON_LABELS[event.reason],
  };
}

/**
 * In-place notice for `ai.chat.handover` (ADR-0019) on the ticket being viewed: the chat now
 * needs a person and its SLA starts. Handovers elsewhere reach the agent through the
 * notification centre (ADR-0024), which toasts them from the member's feed in any page.
 *
 * A teammate taking over (`agent_takeover`, also from bulk assign) is not a chat that needs a
 * person, so it never toasts; the ticket updates live on its own.
 */
@Injectable({ providedIn: 'root' })
export class AiHandoverNotifier {
  private readonly toast = inject(ToastService);
  private readonly seen = new Set<string>();

  /** `currentTicketId`: the ticket on screen; events of other tickets are left to the centre. */
  notify(event: AiHandoverEvent, currentTicketId: string | null): void {
    if (event.reason === 'agent_takeover' || currentTicketId !== event.ticketId) return;
    const key = `${event.ticketId}|${event.at}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.toast.show('This chat was handed over by AI', {
      tone: 'info',
      description: `${handoverText(event).description}. The SLA starts now.`,
    });
  }
}
