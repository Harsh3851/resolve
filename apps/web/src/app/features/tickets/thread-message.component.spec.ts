import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type Message } from '@resolve/shared';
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
