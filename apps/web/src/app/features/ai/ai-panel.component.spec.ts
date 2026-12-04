import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { AiChatDetail, Ticket, TicketAiResponse } from '@resolve/shared';
import { NEVER, of } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { ToastService } from '../../ui/toast/toast.service';
import { makeTicket } from '../tickets/data/fixtures.spec';
import { TicketApi } from '../tickets/data/ticket-api';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';
import { AiPanelComponent } from './ai-panel.component';
import { AiApi } from './data/ai-api';
import { makeChat } from './data/ai-chat.spec';

/*
 * The AI panel clears and reloads only for another ticket. A new version of the same ticket
 * reloads the summary card in place, and only when its AI chat state moved on (a member edit
 * took the chat over while the live stream missed the event).
 */

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('AI panel reloads', () => {
  let gets: number;
  let chatState: AiChatDetail['state'];

  function setup() {
    gets = 0;
    chatState = 'ai_active';
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: AuthService,
          useValue: { role: () => 'owner', can: () => true, activeWorkspace: () => null },
        },
        {
          provide: AiApi,
          useValue: {
            ticket: () => {
              gets += 1;
              const res: TicketAiResponse = {
                aiEnabled: true,
                aiStatus: null,
                triage: null,
                drafts: [],
                actions: [],
                chat: makeChat({ state: chatState }),
              };
              return of(res);
            },
            settings: () => NEVER,
          },
        },
        { provide: WorkspaceEvents, useValue: { events: () => NEVER } },
        { provide: TicketApi, useValue: {} },
        { provide: ToastService, useValue: { success: () => 0, error: () => 0, info: () => 0 } },
      ],
    });
    const fixture = TestBed.createComponent(AiPanelComponent);
    const base = makeTicket({ channel: 'widget' });
    const version = (state: AiChatDetail['state'], extra: Partial<Ticket> = {}): Ticket => ({
      ...base,
      aiChat: { state, turns: 1, handoverReason: null, handoverAt: null, resolvedBy: null },
      ...extra,
    });
    fixture.componentRef.setInput('ticket', version('ai_active'));
    fixture.componentRef.setInput('workspaceId', '01JDQZ0000000000000000000W');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      await wait(400);
      fixture.detectChanges();
    };
    return { fixture, version, el, settle };
  }

  it('a new version in the same AI chat state reloads nothing and keeps the card', async () => {
    const { fixture, version, el, settle } = setup();
    await settle();
    expect(gets).toBe(1);
    const card = el.querySelector('rs-ai-chat-card');
    expect(card).not.toBeNull();

    fixture.componentRef.setInput('ticket', version('ai_active', { tags: ['vip'] }));
    fixture.detectChanges();
    expect(el.querySelector('rs-skeleton')).toBeNull();
    expect(el.querySelector('rs-ai-chat-card')).toBe(card);
    await settle();
    expect(gets).toBe(1);
  });

  it('a state change reloads the card once, in place', async () => {
    const { fixture, version, el, settle } = setup();
    await settle();
    const card = el.querySelector('rs-ai-chat-card');
    expect(card?.querySelector('[data-state="ai_active"]')).not.toBeNull();

    chatState = 'handed_over';
    fixture.componentRef.setInput('ticket', version('handed_over'));
    fixture.detectChanges();
    expect(el.querySelector('rs-skeleton')).toBeNull();
    expect(el.querySelector('rs-ai-chat-card')).toBe(card);
    await settle();
    expect(gets).toBe(2);
    expect(el.querySelector('rs-ai-chat-card')).toBe(card);
    expect(card?.querySelector('[data-state="handed_over"]')).not.toBeNull();
  });

  it('another ticket clears the panel and loads it', async () => {
    const { fixture, version, settle } = setup();
    await settle();
    fixture.componentRef.setInput(
      'ticket',
      version('ai_active', { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' }),
    );
    fixture.detectChanges();
    await settle();
    expect(gets).toBe(2);
  });
});
