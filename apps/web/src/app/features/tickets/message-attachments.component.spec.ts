import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { type Attachment } from '@resolve/shared';
import { of, Subject, throwError } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { ToastService } from '../../ui/toast/toast.service';
import { AttachmentViewerComponent } from './attachment-viewer.component';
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
    const open = jasmine.createSpy('open');
    TestBed.configureTestingModule({
      providers: [
        { provide: AuthService, useValue: { activeWorkspace: signal({ id: WS }) } },
        { provide: AttachmentsApi, useValue: { fetch } },
        { provide: ToastService, useValue: { error } },
        { provide: MatDialog, useValue: { open } },
      ],
    });
    const fixture = TestBed.createComponent(MessageAttachmentsComponent);
    fixture.componentRef.setInput('ticketId', TICKET);
    fixture.componentRef.setInput('messageId', MESSAGE);
    fixture.componentRef.setInput('attachments', attachments);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, fetch, error, open };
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
    expect(el.querySelector('[data-testid="attachment-thumb"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="attachment-file"]')).toBeNull();
    expect(
      el.querySelector('[data-testid="attachment-download"]')?.getAttribute('aria-label'),
    ).toBe('Download shot.png');
    expect(el.querySelector('[data-testid="attachment-open"]')?.getAttribute('aria-label')).toBe(
      'View image shot.png',
    );
  });

  it('opens the full-size viewer from the thumbnail with the blob: URL and a download', async () => {
    const fetch = jasmine
      .createSpy('fetch')
      .and.returnValue(of(new Blob([new Uint8Array([0x89, 0x50])], { type: 'image/png' })));
    const id = 'cccccccccccccccccccccccc';
    const { fixture, el, open } = setup(
      [att({ id, name: 'shot.png', size: 2048, contentType: 'image/png', previewable: true })],
      fetch,
    );
    await fixture.whenStable();
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('[data-testid="attachment-open"]')?.click();
    expect(open).toHaveBeenCalledTimes(1);
    const [component, config] = open.calls.mostRecent().args as [
      unknown,
      { data: { name: string; size: string; src: string }; restoreFocus: boolean },
    ];
    expect(component).toBe(AttachmentViewerComponent);
    expect(config.data.name).toBe('shot.png');
    expect(config.data.size).toBe('2 KB');
    expect(config.data.src.startsWith('blob:')).toBeTrue();
    expect(config.restoreFocus).toBeTrue();
  });

  it('a preview that cannot be fetched falls back to a file card with a working download', async () => {
    const fetch = jasmine.createSpy('fetch').and.returnValue(throwError(() => new Error('403')));
    const id = 'cccccccccccccccccccccccc';
    const { fixture, el } = setup(
      [att({ id, name: 'shot.png', contentType: 'image/png', previewable: true })],
      fetch,
    );
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('[data-testid="attachment-file"]')?.textContent).toContain('PNG');
    expect(el.querySelector('[data-testid="attachment-download"]')).not.toBeNull();
  });

  it('a preview the browser cannot decode (CSP, corrupt file) becomes a file card, never a broken image', async () => {
    const fetch = jasmine
      .createSpy('fetch')
      .and.returnValue(of(new Blob(['not an image'], { type: 'image/png' })));
    const id = 'cccccccccccccccccccccccc';
    const { fixture, el } = setup(
      [att({ id, name: 'shot.png', contentType: 'image/png', previewable: true })],
      fetch,
    );
    await fixture.whenStable();
    fixture.detectChanges();
    const img = el.querySelector<HTMLImageElement>('[data-testid="attachment-preview"]');
    expect(img).not.toBeNull();
    img?.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="attachment-preview"]')).toBeNull();
    expect(el.textContent).not.toContain('Preview of');
    expect(el.querySelector('[data-testid="attachment-file"] .name')?.textContent?.trim()).toBe(
      'shot.png',
    );
  });

  it('previews at most five images per message; the rest are file cards', async () => {
    const fetch = jasmine
      .createSpy('fetch')
      .and.returnValue(of(new Blob([new Uint8Array([0x89, 0x50])], { type: 'image/png' })));
    const images = Array.from({ length: 6 }, (_, i) =>
      att({
        id: String(i).repeat(24),
        name: `p${i}.png`,
        contentType: 'image/png',
        previewable: true,
      }),
    );
    const { fixture, el } = setup(images, fetch);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(el.querySelectorAll('[data-testid="attachment-thumb"]').length).toBe(5);
    expect(el.querySelectorAll('[data-testid="attachment-file"]').length).toBe(1);
  });

  it('fetches each preview once, even when the responses arrive one by one', async () => {
    const pending = new Map<string, Subject<Blob>>();
    const fetch = jasmine.createSpy('fetch').and.callFake((ref: AttachmentRef) => {
      const s = new Subject<Blob>();
      pending.set(ref.attachmentId, s);
      return s.asObservable();
    });
    const ids = ['1', '2', '3'].map((d) => d.repeat(24));
    const { fixture } = setup(
      ids.map((id, i) =>
        att({ id, name: `p${i}.png`, contentType: 'image/png', previewable: true }),
      ),
      fetch,
    );
    await fixture.whenStable();
    expect(fetch).toHaveBeenCalledTimes(3);
    // The first answer lands while the others are still in flight, then the failed one.
    for (const id of ids.slice(0, 2)) {
      const s = pending.get(id);
      s?.next(new Blob([new Uint8Array([0x89, 0x50])], { type: 'image/png' }));
      s?.complete();
      await fixture.whenStable();
      fixture.detectChanges();
    }
    pending.get(ids[2] ?? '')?.error(new Error('403'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.calls.allArgs().map(([ref]) => (ref as AttachmentRef).attachmentId)).toEqual(ids);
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
    expect(el.querySelector('.name')?.getAttribute('title')).toBe('invoice.html');
    expect(el.querySelector('[data-testid="attachment-file"]')?.textContent).toContain('PDF');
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
      'Not kept: over the 2 MB or image size limit',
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
