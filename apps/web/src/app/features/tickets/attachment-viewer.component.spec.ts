import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import {
  AttachmentViewerComponent,
  type AttachmentViewerData,
} from './attachment-viewer.component';

describe('AttachmentViewerComponent', () => {
  function setup(download = jasmine.createSpy('download').and.resolveTo(undefined)) {
    const close = jasmine.createSpy('close');
    const data: AttachmentViewerData = {
      name: 'Screenshot from 2026-12-03 22-29-10.png',
      size: '485 KB',
      src: 'blob:http://localhost/abc',
      download,
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: MAT_DIALOG_DATA, useValue: data },
        { provide: MatDialogRef, useValue: { close } },
      ],
    });
    const fixture = TestBed.createComponent(AttachmentViewerComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, download, close };
  }

  it('shows the image with its name as alt text, the name and the size', () => {
    const { el } = setup();
    const img = el.querySelector<HTMLImageElement>('[data-testid="viewer-image"]');
    expect(img?.getAttribute('src')).toBe('blob:http://localhost/abc');
    expect(img?.alt).toBe('Screenshot from 2026-12-03 22-29-10.png');
    expect(el.querySelector('h2')?.textContent?.trim()).toBe(
      'Screenshot from 2026-12-03 22-29-10.png',
    );
    expect(el.textContent).toContain('485 KB');
  });

  it('starts fitted to the screen and toggles to actual size (aria-pressed follows)', () => {
    const { fixture, el } = setup();
    const zoom = el.querySelector<HTMLButtonElement>('[data-testid="viewer-zoom"]');
    expect(zoom?.getAttribute('aria-label')).toBe('Actual size');
    expect(zoom?.getAttribute('aria-pressed')).toBe('false');
    expect(el.querySelector('.stage')?.classList.contains('actual')).toBeFalse();
    zoom?.click();
    fixture.detectChanges();
    expect(zoom?.getAttribute('aria-label')).toBe('Fit to screen');
    expect(zoom?.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('.stage')?.classList.contains('actual')).toBeTrue();
  });

  it('downloads through the caller once, even when clicked twice', async () => {
    let finish: () => void = () => undefined;
    const download = jasmine
      .createSpy('download')
      .and.returnValue(new Promise<void>((resolve) => (finish = resolve)));
    const { fixture, el } = setup(download);
    const button = el.querySelector<HTMLButtonElement>('[data-testid="viewer-download"]');
    button?.click();
    button?.click();
    expect(download).toHaveBeenCalledTimes(1);
    finish();
    await fixture.whenStable();
  });

  it('has a labelled close button that closes the dialog', () => {
    const { el, close } = setup();
    const button = el.querySelector<HTMLButtonElement>('[data-testid="viewer-close"]');
    expect(button?.getAttribute('aria-label')).toBe('Close');
    button?.click();
    expect(close).toHaveBeenCalled();
  });
});
