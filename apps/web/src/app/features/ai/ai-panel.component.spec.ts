import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { AiChatDetail, AiDraft, Message, Ticket, TicketAiResponse } from '@resolve/shared';
import { NEVER, of, throwError } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { ToastService } from '../../ui/toast/toast.service';
import { makeTicket } from '../tickets/data/fixtures.spec';
import { TicketApi } from '../tickets/data/ticket-api';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';
import { AiPanelComponent, customerMessagesSince } from './ai-panel.component';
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

/*
 * Production QA: after a draft was replaced, Approve on the copy still on screen answered 409
 * (`DRAFT_NOT_PENDING`). The panel must say what happened and show the current draft, also when
 * the page missed the live event about the replacement.
 */
describe('AI panel: a decision on a draft that was replaced (409)', () => {
  const draft = (id: string, over: Partial<AiDraft> = {}): AiDraft =>
    ({
      id,
      ticketId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      status: 'proposed',
      body: 'Refunds take 5 business days.[1]',
      noConfidentAnswer: false,
      flags: [],
      citations: [
        {
          n: 1,
          chunkId: 'c1',
          documentId: 'd1',
          title: 'Refund policy',
          anchor: null,
          snippet: 'Refunds are processed within 5 business days.',
          similarity: 0.82,
        },
      ],
      confidence: 0.8,
      grounding: {
        factualSentences: 1,
        citedSentences: 1,
        removedSentences: 0,
        citationMarkers: 1,
        validMarkers: 1,
      },
      provider: 'groq',
      model: 'm',
      promptVersion: 'draft-v3',
      outcome: null,
      finalText: null,
      editDistance: null,
      editRatio: null,
      decidedBy: null,
      decidedAt: null,
      rejectReason: null,
      sentMessageId: null,
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:00:00.000Z',
      ...over,
    }) as AiDraft;

  const OLD = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const NEW = 'cccccccccccccccccccccccc';
  const NOT_PENDING_TEXT =
    'This draft is no longer waiting: it was replaced by a newer one, or already sent or discarded.';
  const failure = (status: number, error: Record<string, string>) =>
    throwError(() => new HttpErrorResponse({ status, error: { error } }));
  const notPending = () =>
    failure(409, {
      code: 'CONFLICT',
      reason: 'DRAFT_NOT_PENDING',
      message: 'This draft was already decided',
    });

  function setup(approveDraft: () => ReturnType<typeof notPending> = notPending) {
    // What the server holds: the page loaded before the replacement, then the old draft was
    // discarded as superseded and a new one proposed.
    let server: AiDraft[] = [draft(OLD)];
    let gets = 0;
    const approved: string[] = [];
    const errors: { title: string; description: string | undefined }[] = [];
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
                aiStatus: 'triaged',
                triage: null,
                drafts: server,
                actions: [],
                chat: null,
              };
              return of(res);
            },
            settings: () => NEVER,
            approveDraft: (_ws: string, _ticket: string, draftId: string) => {
              approved.push(draftId);
              return approveDraft();
            },
          },
        },
        { provide: WorkspaceEvents, useValue: { events: () => NEVER } },
        { provide: TicketApi, useValue: {} },
        {
          provide: ToastService,
          useValue: {
            success: () => 0,
            info: () => 0,
            error: (title: string, opts?: { description?: string }) =>
              errors.push({ title, description: opts?.description }),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(AiPanelComponent);
    fixture.componentRef.setInput('ticket', makeTicket({ aiStatus: 'triaged' }));
    fixture.componentRef.setInput('workspaceId', '01JDQZ0000000000000000000W');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      await wait(400);
      fixture.detectChanges();
    };
    const replaceOnServer = () => {
      server = [
        draft(NEW, { body: 'Refunds take 3 business days since December.[1]' }),
        draft(OLD, { status: 'discarded', outcome: 'superseded' }),
      ];
    };
    const shown = () =>
      el.querySelector('[data-testid="ai-draft"] [data-testid="ai-draft-body"]')?.textContent ?? '';
    const approveButton = () => el.querySelector<HTMLButtonElement>('[data-testid="ai-approve"]');
    return {
      fixture,
      el,
      settle,
      replaceOnServer,
      shown,
      approveButton,
      approved,
      errors,
      gets: () => gets,
    };
  }

  it('says the draft was replaced and shows the current one', async () => {
    const t = setup();
    await t.settle();
    expect(t.shown()).toContain('5 business days');
    t.replaceOnServer(); // the live event about it never reached this page

    expect(t.approveButton()?.disabled).toBeFalse();
    t.approveButton()?.click();
    await t.settle();

    expect(t.approved).toEqual([OLD]);
    expect(t.errors).toEqual([{ title: 'The draft was not sent', description: NOT_PENDING_TEXT }]);
    // Reloaded once: the new draft is the one on screen, with its own Approve button.
    expect(t.gets()).toBe(2);
    expect(t.shown()).toContain('3 business days since December');
    expect(t.el.querySelector('[data-testid="ai-draft"]')?.getAttribute('data-status')).toBe(
      'proposed',
    );
    expect(t.approveButton()).not.toBeNull();
  });

  it('reloads after the same answer to an approval from the composer', async () => {
    const t = setup();
    await t.settle();
    t.replaceOnServer();
    const message = await t.fixture.componentInstance.approveFromComposer(draft(OLD), {
      confirmUnverifiedSender: false,
      acknowledgedIssues: [],
      acknowledgeStale: false,
    });
    expect(message).toBe(`Not sent. ${NOT_PENDING_TEXT}`);
    await t.settle();
    expect(t.gets()).toBe(2);
    expect(t.shown()).toContain('3 business days since December');
  });

  it('other failures do not reload the panel', async () => {
    const t = setup(() => failure(500, { code: 'INTERNAL', message: 'boom' }));
    await t.settle();
    t.approveButton()?.click();
    await t.settle();
    expect(t.errors.map((e) => e.title)).toEqual(['The draft was not sent']);
    expect(t.gets()).toBe(1);
    expect(t.shown()).toContain('5 business days');
  });
});

describe('customerMessagesSince (out-of-date draft)', () => {
  const since = Date.parse('2026-12-04T10:00:00.000Z');
  const file = { name: 'shot.png' } as Message['attachments'][number];
  const msg = (over: Partial<Message>) =>
    ({
      direction: 'in',
      createdAt: '2026-12-04T10:05:00.000Z',
      text: '',
      attachments: [],
      ...over,
    }) as Message;

  it('names a file-only message by its files instead of an empty entry', () => {
    expect(customerMessagesSince([msg({ attachments: [file] })], since)).toEqual([
      '📎 1 attachment',
    ]);
    expect(
      customerMessagesSince([msg({ text: 'Attached shot.png', attachments: [file] })], since),
    ).toEqual(['📎 1 attachment']);
  });

  it('keeps text (cut at 400 characters) and skips older and outgoing messages', () => {
    const out = customerMessagesSince(
      [
        msg({ text: 'Still broken', attachments: [file] }),
        msg({ text: 'x'.repeat(401) }),
        msg({ text: 'before', createdAt: '2026-12-04T09:00:00.000Z' }),
        msg({ text: 'agent', direction: 'out' }),
      ],
      since,
    );
    expect(out).toEqual(['Still broken', `${'x'.repeat(400)}…`]);
  });
});
