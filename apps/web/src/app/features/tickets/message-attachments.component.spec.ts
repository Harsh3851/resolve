import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type Attachment } from '@resolve/shared';
import { of, throwError } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { ToastService } from '../../ui/toast/toast.service';
import { AttachmentsApi, type AttachmentRef } from './data/attachments-api';
import { MessageAttachmentsComponent } from './message-attachments.component';

const WS = '01JDKZ6N0000000000000000WS';
const TICKET = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const MESSAGE = 'bbbbbbbbbbbbbbbbbbbbbbbb';

const att = (over: Partial<Attachment>): Attachment => ({
  id: null,
  name: 'file.bin',
  size: 10,
  contentType: 'application/octet-stream',
  sha256: null,
  note: null,
  previewable: false,
  ...over,
});

describe('MessageAttachmentsComponent', () => {
  function setup(attachments: Attachment[], fetch = jasmine.createSpy('fetch')) {
    const error = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      providers: [
        { provide: AuthService, useValue: { activeWorkspace: signal({ id: WS }) } },
        { provide: AttachmentsApi, useValue: { fetch } },
        { provide: ToastService, useValue: { error } },
      ],
    });
    const fixture = TestBed.createComponent(MessageAttachmentsComponent);
    fixture.componentRef.setInput('ticketId', TICKET);
    fixture.componentRef.setInput('messageId', MESSAGE);
    fixture.componentRef.setInput('attachments', attachments);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, fetch, error };
  }

  it('previews stored raster images through a blob: URL and offers a download', async () => {
    const fetch = jasmine
      .createSpy('fetch')
      .and.returnValue(of(new Blob([new Uint8Array([0x89, 0x50])], { type: 'image/png' })));
    const id = 'cccccccccccccccccccccccc';
    const { fixture, el } = setup(
      [att({ id, name: 'shot.png', contentType: 'image/png', previewable: true })],
      fetch,
    );
    await fixture.whenStable();
    fixture.detectChanges();
    const ref: AttachmentRef = {
      workspaceId: WS,
      ticketId: TICKET,
      messageId: MESSAGE,
      attachmentId: id,
    };
    expect(fetch).toHaveBeenCalledWith(ref, 'inline');
    const img = el.querySelector<HTMLImageElement>('[data-testid="attachment-preview"]');
    expect(img?.src.startsWith('blob:')).toBeTrue();
    expect(img?.alt).toBe('Preview of shot.png');
    expect(el.querySelector('[data-testid="attachment-download"]')?.textContent).toContain(
      'Download',
    );
  });

  it('does not fetch PDFs for a preview; downloading one fetches it as an attachment', async () => {
    const fetch = jasmine
      .createSpy('fetch')
      .and.returnValue(of(new Blob(['%PDF-1.7'], { type: 'application/pdf' })));
    const id = 'dddddddddddddddddddddddd';
    const { fixture, el } = setup(
      [att({ id, name: 'bill.pdf', contentType: 'application/pdf' })],
      fetch,
    );
    await fixture.whenStable();
    expect(fetch).not.toHaveBeenCalled();
    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    el.querySelector<HTMLButtonElement>('[data-testid="attachment-download"]')?.click();
    await fixture.whenStable();
    expect(fetch).toHaveBeenCalledWith(jasmine.objectContaining({ attachmentId: id }));
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('saves a file under an extension that matches its verified type', async () => {
    const fetch = jasmine
      .createSpy('fetch')
      .and.returnValue(of(new Blob(['%PDF-1.7'], { type: 'application/pdf' })));
    const { fixture, el } = setup(
      [
        att({
          id: 'ffffffffffffffffffffffff',
          name: 'invoice.html',
          contentType: 'application/pdf',
        }),
      ],
      fetch,
    );
    let saved = '';
    spyOn(HTMLAnchorElement.prototype, 'click').and.callFake(function (this: HTMLAnchorElement) {
      saved = this.download;
    });
    el.querySelector<HTMLButtonElement>('[data-testid="attachment-download"]')?.click();
    await fixture.whenStable();
    expect(saved).toBe('invoice.pdf');
    // Long names are truncated on screen; the full name stays available as a tooltip.
    expect(el.querySelector('.text')?.getAttribute('title')).toBe('invoice.html');
  });

  it('explains why a file was not kept and offers no download', () => {
    const { el } = setup([
      att({ name: 'page.html', note: 'unsupported_type' }),
      att({ name: 'big.pdf', note: 'too_large' }),
      att({ name: 'old.png' }),
    ]);
    const notes = [...el.querySelectorAll('[data-testid="attachment-note"]')].map((n) =>
      n.textContent?.trim(),
    );
    expect(notes).toEqual([
      'Not kept: only PNG, JPEG, WebP and PDF files are stored',
      'Not kept: over the 2 MB limit',
    ]);
    expect(el.querySelector('[data-testid="attachment-download"]')).toBeNull();
    expect(el.querySelectorAll('[data-testid="attachment"]').length).toBe(3);
  });

  it('reports a failed download', async () => {
    const fetch = jasmine.createSpy('fetch').and.returnValue(throwError(() => new Error('boom')));
    const { fixture, el, error } = setup(
      [att({ id: 'eeeeeeeeeeeeeeeeeeeeeeee', name: 'x.pdf', contentType: 'application/pdf' })],
      fetch,
    );
    el.querySelector<HTMLButtonElement>('[data-testid="attachment-download"]')?.click();
    await fixture.whenStable();
    expect(error).toHaveBeenCalledWith('Could not download the file', jasmine.any(Object));
  });
});
