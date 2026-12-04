import { TestBed } from '@angular/core/testing';
import { ToastService } from '../../../ui/toast/toast.service';
import { type AiHandoverEvent, AiHandoverNotifier, handoverText } from './ai-handover-notifier';

interface Shown {
  title: string;
  description?: string;
  action?: { label: string; run: () => void };
}

describe('AiHandoverNotifier', () => {
  function setup() {
    const shown: Shown[] = [];
    TestBed.configureTestingModule({
      providers: [
        {
          provide: ToastService,
          useValue: {
            show: (title: string, options: Omit<Shown, 'title'> = {}) => {
              shown.push({ title, ...options });
              return shown.length;
            },
          },
        },
      ],
    });
    return { notifier: TestBed.inject(AiHandoverNotifier), shown };
  }

  const event = (n: number, reason: AiHandoverEvent['reason'] = 'customer_requested') =>
    ({
      ticketId: n.toString(16).padStart(24, '0'),
      number: n,
      reason,
      at: `2026-12-02T10:00:0${String(n % 10)}.000Z`,
    }) satisfies AiHandoverEvent;

  it('names the chat and the reason', () => {
    expect(handoverText(event(42))).toEqual({
      title: 'Chat #42 handed over by AI',
      description: jasmine.any(String) as unknown as string,
    });
  });

  it('tells the agent on the ticket itself, once, without an "Open ticket" action', () => {
    const { notifier, shown } = setup();
    notifier.notify(event(5), event(5).ticketId);
    notifier.notify(event(5), event(5).ticketId); // replayed after a reconnect
    expect(shown.length).toBe(1);
    expect(shown[0]?.title).toBe('This chat was handed over by AI');
    expect(shown[0]?.description).toContain('The SLA starts now');
    expect(shown[0]?.action).toBeUndefined();
  });

  it('leaves handovers of other tickets to the notification centre', () => {
    const { notifier, shown } = setup();
    notifier.notify(event(7), null);
    notifier.notify(event(8), event(9).ticketId);
    expect(shown).toEqual([]);
  });

  it('never toasts a teammate taking over (also from bulk assign)', () => {
    const { notifier, shown } = setup();
    notifier.notify(event(2, 'agent_takeover'), event(2).ticketId);
    expect(shown).toEqual([]);
  });
});
