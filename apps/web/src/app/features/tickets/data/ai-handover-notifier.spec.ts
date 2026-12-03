import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ToastService } from '../../../ui/toast/toast.service';
import {
  type AiHandoverEvent,
  AiHandoverNotifier,
  HANDOVER_BURST_MS,
  handoverText,
} from './ai-handover-notifier';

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
        provideRouter([]),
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
    const router = TestBed.inject(Router);
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    return { notifier: TestBed.inject(AiHandoverNotifier), shown, navigate };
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

  it('toasts one handover once, with "Open ticket"', fakeAsync(() => {
    const { notifier, shown, navigate } = setup();
    notifier.notify(event(7));
    notifier.notify(event(7)); // replayed after a reconnect
    tick(HANDOVER_BURST_MS);
    expect(shown.length).toBe(1);
    expect(shown[0]?.title).toBe('Chat #7 handed over by AI');
    shown[0]?.action?.run();
    expect(navigate).toHaveBeenCalledWith(['/tickets', event(7).ticketId]);
  }));

  it('never toasts a teammate taking over (also from bulk assign)', fakeAsync(() => {
    const { notifier, shown } = setup();
    notifier.notify(event(1, 'agent_takeover'));
    notifier.notify(event(2, 'agent_takeover'), event(2).ticketId);
    tick(HANDOVER_BURST_MS);
    expect(shown).toEqual([]);
  }));

  it('coalesces a burst into one "N chats handed over" toast that opens the view', fakeAsync(() => {
    const { notifier, shown, navigate } = setup();
    for (const n of [1, 2, 3]) notifier.notify(event(n));
    tick(HANDOVER_BURST_MS);
    expect(shown.length).toBe(1);
    expect(shown[0]?.title).toBe('3 chats handed over by AI');
    expect(shown[0]?.action?.label).toBe('Open AI handovers');
    shown[0]?.action?.run();
    const [commands, extras] = navigate.calls.mostRecent().args as [
      string[],
      { queryParams: Record<string, string | null> },
    ];
    expect(commands).toEqual(['/inbox']);
    expect(extras.queryParams['ai']).toBe('handed_over');
    // The next handover after the window gets its own toast again.
    notifier.notify(event(4));
    tick(HANDOVER_BURST_MS);
    expect(shown.length).toBe(2);
    expect(shown[1]?.title).toBe('Chat #4 handed over by AI');
  }));

  it('tells the agent on the ticket itself without an "Open ticket" action', fakeAsync(() => {
    const { notifier, shown } = setup();
    notifier.notify(event(5), event(5).ticketId);
    expect(shown.length).toBe(1);
    expect(shown[0]?.title).toBe('This chat was handed over by AI');
    expect(shown[0]?.action).toBeUndefined();
    tick(HANDOVER_BURST_MS);
    expect(shown.length).toBe(1);
  }));
});
