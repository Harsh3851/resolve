import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { provideRouter } from '@angular/router';
import { type Message } from '@resolve/shared';
import { NEVER } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { ToastService } from '../../ui/toast/toast.service';
import { AttachmentsApi } from './data/attachments-api';
import { makeMessage } from './data/fixtures.spec';
import { ThreadMessageComponent } from './thread-message.component';

describe('ThreadMessageComponent (AI answers)', () => {
  function render(message: Message): HTMLElement {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(ThreadMessageComponent);
    fixture.componentRef.setInput('message', message);
    fixture.componentRef.setInput('author', 'Website visitor');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const answer = (assistantName?: string) =>
    makeMessage({
      authorType: 'ai',
      direction: 'out',
      chat: {
        kind: 'answer',
        citations: [],
        ...(assistantName === undefined ? {} : { assistantName }),
      },
    });

  it('names the AI answer with the assistant name the visitor saw', () => {
    const el = render(answer('Asha'));
    expect(el.textContent).toContain('Asha (AI)');
    expect(el.textContent).toContain('AI answer (sent automatically)');
    expect(el.querySelector('[data-testid="ai-answer-chip"]')).not.toBeNull();
  });

  it('falls back to "AI assistant" on older messages without a stored name', () => {
    const el = render(answer());
    expect(el.textContent).toContain('AI assistant');
    expect(el.textContent).not.toContain('(AI)');
  });
});

describe('ThreadMessageComponent (messages with files, ADR-0023)', () => {
  const file = {
    id: 'cccccccccccccccccccccccc',
    name: 'Screenshot 22-29-10.png',
    size: 485 * 1024,
    contentType: 'image/png',
    sha256: null,
    note: null,
    previewable: true,
  };

  function render(message: Message): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: AuthService, useValue: { activeWorkspace: signal({ id: 'ws' }) } },
        { provide: AttachmentsApi, useValue: { fetch: () => NEVER } },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: MatDialog, useValue: { open: () => undefined } },
      ],
    });
    const fixture = TestBed.createComponent(ThreadMessageComponent);
    fixture.componentRef.setInput('message', message);
    fixture.componentRef.setInput('author', 'Website visitor');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('a message that is only files renders no empty text paragraph', () => {
    const el = render(makeMessage({ text: '', attachments: [file] }));
    expect(el.querySelector('[data-testid="message-text"]')).toBeNull();
    expect(el.querySelector('.body')).toBeNull();
    expect(el.querySelector('[data-testid="message-attachments"]')).not.toBeNull();
  });

  it('hides the automatic "Attached <name>" caption of older widget messages', () => {
    const el = render(makeMessage({ text: `Attached ${file.name}`, attachments: [file] }));
    expect(el.querySelector('[data-testid="message-text"]')).toBeNull();
    expect(el.textContent).not.toContain(`Attached ${file.name}`);
  });

  it('keeps a real caption, and text that only resembles the old caption', () => {
    const caption = render(makeMessage({ text: 'The checkout shows this', attachments: [file] }));
    expect(caption.querySelector('[data-testid="message-text"]')?.textContent).toBe(
      'The checkout shows this',
    );
    TestBed.resetTestingModule();
    const other = render(makeMessage({ text: 'Attached another.png', attachments: [file] }));
    expect(other.querySelector('[data-testid="message-text"]')?.textContent).toBe(
      'Attached another.png',
    );
  });
});
