import { TestBed } from '@angular/core/testing';
import { type ComposerDraft, ReplyComposerComponent } from './reply-composer.component';

describe('ReplyComposerComponent', () => {
  async function setup(result: () => Promise<string | null>) {
    const drafts: ComposerDraft[] = [];
    const fixture = TestBed.createComponent(ReplyComposerComponent);
    fixture.componentRef.setInput('recipient', 'c@example.com');
    fixture.componentRef.setInput('send', (d: ComposerDraft) => {
      drafts.push(d);
      return result();
    });
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const box = el.querySelector<HTMLTextAreaElement>('[data-testid="composer-text"]');
    if (!box) throw new Error('no textarea');
    const type = (text: string): void => {
      box.value = text;
      box.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    const send = async (): Promise<void> => {
      el.querySelector<HTMLButtonElement>('[data-testid="composer-send"]')?.click();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    return { fixture, el, box, type, send, drafts };
  }

  it('keeps the draft and says why when sending fails, then clears it on success', async () => {
    let fail = true;
    const { el, box, type, send, drafts } = await setup(() =>
      Promise.resolve(fail ? 'Your reply was not sent. You are offline.' : null),
    );
    type('Thanks, looking into it');
    await send();
    expect(drafts[0]).toEqual({
      mode: 'reply',
      text: 'Thanks, looking into it',
      status: 'pending',
    });
    expect(box.value).toBe('Thanks, looking into it');
    expect(el.querySelector('[data-testid="composer-error"]')?.textContent).toContain('not sent');
    expect(el.querySelector('[data-testid="composer-send"]')?.textContent).toContain('Try again');

    fail = false;
    await send();
    expect(drafts.length).toBe(2);
    expect(box.value).toBe('');
    expect(el.querySelector('[data-testid="composer-error"]')).toBeNull();
  });

  it('sends internal notes in note mode and never with an empty body', async () => {
    const { el, type, send, drafts } = await setup(() => Promise.resolve(null));
    await send();
    expect(drafts.length).toBe(0);
    el.querySelector<HTMLButtonElement>('[data-testid="mode-note"]')?.click();
    type('Customer is on the legacy plan');
    await send();
    expect(drafts[0]?.mode).toBe('note');
  });

  it('offers only notes when the role cannot reply', () => {
    const fixture = TestBed.createComponent(ReplyComposerComponent);
    fixture.componentRef.setInput('canReply', false);
    fixture.componentRef.setInput('send', () => Promise.resolve(null));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="mode-reply"]')).toBeNull();
  });
  it('keeps separate drafts per mode and per ticket, and restores them (review M4)', async () => {
    sessionStorage.clear();
    const { fixture, el, box, type } = await setup(() => Promise.resolve(null));
    fixture.componentRef.setInput('draftKey', 'ws.t1');
    fixture.detectChanges();
    type('Dear customer');
    el.querySelector<HTMLButtonElement>('[data-testid="mode-note"]')?.click();
    fixture.detectChanges();
    expect(box.value).toBe('');
    type('internal only');
    el.querySelector<HTMLButtonElement>('[data-testid="mode-reply"]')?.click();
    fixture.detectChanges();
    expect(box.value).toBe('Dear customer');

    // Another ticket starts empty; coming back restores both drafts.
    fixture.componentRef.setInput('draftKey', 'ws.t2');
    fixture.detectChanges();
    expect(box.value).toBe('');
    fixture.componentRef.setInput('draftKey', 'ws.t1');
    fixture.detectChanges();
    expect(box.value).toBe('Dear customer');
    expect(sessionStorage.getItem('rs.draft.ws.t1.note')).toBe('internal only');
    sessionStorage.clear();
  });
});
