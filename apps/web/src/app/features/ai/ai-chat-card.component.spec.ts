import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type AiChatDetail, type Ticket } from '@resolve/shared';
import { type Observable, of, throwError } from 'rxjs';
import { makeTicket } from '../tickets/data/fixtures.spec';
import { AiChatCardComponent } from './ai-chat-card.component';
import { AiApi } from './data/ai-api';
import { makeChat } from './data/ai-chat.spec';

/** Waits for the click handler's promise chain (toast timers keep the zone busy for seconds). */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
}

describe('AiChatCardComponent', () => {
  function setup(chat: AiChatDetail, takeOver: () => Observable<Ticket>, canTakeOver = true) {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: AiApi, useValue: { takeOverChat: takeOver } }],
    });
    const fixture = TestBed.createComponent(AiChatCardComponent);
    fixture.componentRef.setInput('chat', chat);
    fixture.componentRef.setInput('ticket', makeTicket({ channel: 'widget' }));
    fixture.componentRef.setInput('workspaceId', '01JDQZ0000000000000000000W');
    fixture.componentRef.setInput('canTakeOver', canTakeOver);
    const emitted: (Ticket | null)[] = [];
    fixture.componentInstance.takenOver.subscribe((t) => emitted.push(t));
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, emitted };
  }

  it('shows the summary as plain text: intent, why, visitor, follow-up email, turns', () => {
    const { el } = setup(
      makeChat({
        summary: {
          intent: 'Pay at http://evil.example now',
          sentiment: -0.6,
          topic: 'billing_dispute',
          visitorVerified: false,
          followUpEmail: 'priya@customer.example',
        },
      }),
      () => of(makeTicket()),
    );
    expect(el.querySelector('[data-testid="ai-chat-headline"]')?.textContent).toContain(
      'AI handover · Customer asked for a person',
    );
    const intent = el.querySelector('[data-testid="ai-chat-intent"]');
    expect(intent?.textContent).toContain('hxxp://evil[.]example');
    expect(intent?.querySelector('a')).toBeNull();
    expect(el.querySelector('[data-testid="ai-chat-why"]')?.textContent).toContain(
      "('agent se baat')",
    );
    expect(el.textContent).toContain('Anonymous visitor');
    expect(el.querySelector('[data-testid="ai-chat-follow-up"]')?.textContent).toContain(
      'priya@customer.example',
    );
    expect(el.textContent).toContain('Negative');
    expect(el.textContent).toContain('Billing dispute');
    const turns = el.querySelector('[data-testid="ai-chat-turns"]');
    expect(turns?.textContent).toContain('Refund policy');
    expect(turns?.textContent).toContain('Customer: not helpful');
    expect(el.querySelector('[data-testid="ai-chat-details"]')).not.toBeNull();
    // No take-over once the AI no longer has the chat.
    expect(el.querySelector('[data-testid="ai-take-over"]')).toBeNull();
  });

  it('takes over while the AI answers and emits the new ticket', async () => {
    const updated = makeTicket({ channel: 'widget' });
    const { el, emitted } = setup(
      makeChat({ state: 'ai_active', handover: null, handoverReason: null, handoverAt: null }),
      () => of(updated),
    );
    const button = el.querySelector<HTMLButtonElement>('[data-testid="ai-take-over"]');
    expect(button).not.toBeNull();
    button?.click();
    await until(() => emitted.length > 0);
    expect(emitted).toEqual([updated]);
  });

  it('reloads instead of failing when the AI no longer has the chat (409)', async () => {
    const { el, emitted } = setup(
      makeChat({ state: 'ai_active', handover: null, handoverReason: null, handoverAt: null }),
      () =>
        throwError(
          () =>
            new HttpErrorResponse({
              status: 409,
              error: { error: { code: 'CONFLICT', reason: 'AI_CHAT_NOT_ACTIVE', message: 'x' } },
            }),
        ),
    );
    el.querySelector<HTMLButtonElement>('[data-testid="ai-take-over"]')?.click();
    await until(() => emitted.length > 0);
    expect(emitted).toEqual([null]);
  });

  it('offers "Take over" on a chat the AI resolved (it reopens it for the team)', () => {
    const { el } = setup(
      makeChat({ state: 'ai_resolved', resolvedBy: 'visitor_confirmed', handover: null }),
      () => of(makeTicket()),
    );
    expect(el.querySelector('[data-testid="ai-take-over"]')).not.toBeNull();
    expect(el.textContent).toContain('Taking over reopens it for the team');
  });

  it('hides "Take over" from roles that cannot reply', () => {
    const { el } = setup(
      makeChat({ state: 'ai_active', handover: null }),
      () => of(makeTicket()),
      false,
    );
    expect(el.querySelector('[data-testid="ai-take-over"]')).toBeNull();
  });
});
