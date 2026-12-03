import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AI_HANDOVER_REASON_LABELS, type SseEventData } from '@resolve/shared';
import { ToastService } from '../../../ui/toast/toast.service';
import { BUILT_IN_VIEWS, filterToParams } from './ticket-filters';

export type AiHandoverEvent = SseEventData<'ai.chat.handover'>;

/** Long enough to notice and act on, short enough not to pile up on a busy desk. */
const TOAST_MS = 12_000;
/** Replayed events (reconnect with Last-Event-ID) must not toast twice. */
const SEEN_LIMIT = 200;
/** Handovers arriving within this window share one snackbar ("3 chats handed over by AI"). */
export const HANDOVER_BURST_MS = 1_500;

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
 * Snackbar for `ai.chat.handover` (ADR-0019): an AI-first widget chat now needs a person. Pages
 * that already hold the workspace stream (inbox, ticket) pass the event in; this service never
 * opens a stream of its own (streams are capped per account).
 *
 * A teammate taking over (`agent_takeover`, also from bulk assign) is not a chat that needs a
 * person, so it never toasts; the ticket updates live on its own. Bursts share one snackbar.
 */
@Injectable({ providedIn: 'root' })
export class AiHandoverNotifier {
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly seen = new Set<string>();
  private pending: AiHandoverEvent[] = [];
  private burstTimer: ReturnType<typeof setTimeout> | undefined;

  /** `currentTicketId`: the ticket on screen (no "Open ticket" action for itself). */
  notify(event: AiHandoverEvent, currentTicketId: string | null = null): void {
    if (event.reason === 'agent_takeover') return;
    const key = `${event.ticketId}|${event.at}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    if (currentTicketId === event.ticketId) {
      this.toast.show('This chat was handed over by AI', {
        tone: 'info',
        description: `${handoverText(event).description}. The SLA starts now.`,
      });
      return;
    }
    this.pending.push(event);
    this.burstTimer ??= setTimeout(() => {
      this.flush();
    }, HANDOVER_BURST_MS);
  }

  private flush(): void {
    const events = this.pending;
    this.pending = [];
    this.burstTimer = undefined;
    const [event] = events;
    if (!event) return;
    if (events.length > 1) {
      const view = BUILT_IN_VIEWS.find((v) => v.id === 'ai-handovers');
      this.toast.show(`${String(events.length)} chats handed over by AI`, {
        tone: 'info',
        description: 'They are waiting in AI handovers.',
        duration: TOAST_MS,
        action: {
          label: 'Open AI handovers',
          run: () => {
            void this.router.navigate(['/inbox'], {
              queryParams: view ? filterToParams(view.filter) : {},
            });
          },
        },
      });
      return;
    }
    const { title, description } = handoverText(event);
    this.toast.show(title, {
      tone: 'info',
      description,
      duration: TOAST_MS,
      action: {
        label: 'Open ticket',
        run: () => {
          void this.router.navigate(['/tickets', event.ticketId]);
        },
      },
    });
  }
}
