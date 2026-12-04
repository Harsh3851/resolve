import {
  attachmentFileName,
  isAttachmentContentType,
  safeFileName,
  type WidgetAttachment,
} from '@resolve/shared';
import type { WidgetApi } from './api.js';
import { h, icon, uid } from './dom.js';
import { fill, type Strings } from './i18n.js';

/*
 * Files in the conversation (ADR-0023), for the visitor's own and the team's messages alike:
 * images as thumbnails that open a viewer inside the panel, every other file (and an image that
 * cannot be shown) as a chip with a download button. The bytes come from the visitor route with
 * the bearer token and are shown through blob: URLs (a plain <img src> cannot send the token);
 * every URL made here is revoked when the conversation is cleared.
 */

/** Material "description" (Apache-2.0). */
export const DOC_ICON =
  'M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z';
/** Material "image" (Apache-2.0). */
export const IMAGE_ICON =
  'M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z';
/** Material "file_download" (Apache-2.0). */
const DOWNLOAD_ICON = 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z';
export const CLOSE_ICON =
  'M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6z';

export function formatSize(n: number): string {
  if (n < 1024) return `${String(n)} B`;
  if (n < 1024 * 1024) return `${String(Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** "PDF · 120 KB": the kind of file, then its size. */
export function fileLabel(contentType: string, size: number, t: Strings): string {
  const kind =
    contentType === 'application/pdf'
      ? t.filePdf
      : contentType.startsWith('image/')
        ? t.fileImage
        : t.fileOther;
  return `${kind} · ${formatSize(size)}`;
}

/** The name a download is saved under: no folders or control characters, extension = type. */
export function downloadName(name: string, contentType: string): string {
  return isAttachmentContentType(contentType)
    ? attachmentFileName(name, contentType)
    : safeFileName(name);
}

/**
 * A file as this widget understands it, whatever the API sent: an API from before ADR-0023 lists
 * only `{ name, size }`, so a missing id, type or preview flag makes a metadata-only chip (no
 * download) instead of a crash.
 */
export function normaliseFile(raw: Partial<WidgetAttachment>): WidgetAttachment {
  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null,
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : 'attachment',
    size: typeof raw.size === 'number' && Number.isFinite(raw.size) ? Math.max(0, raw.size) : 0,
    contentType: typeof raw.contentType === 'string' ? raw.contentType : '',
    previewable: raw.previewable === true && typeof raw.contentType === 'string',
  };
}

export interface FileViewOptions {
  doc: Document;
  t: Strings;
  api: Pick<WidgetApi, 'attachment'>;
  /** The panel: the viewer covers it, and the rest of it is inert while the viewer is open. */
  layer: HTMLElement;
  /** Shows a short message to the visitor (the panel's status line). */
  notify: (text: string) => void;
  /** A thumbnail decoded and took its full height (the log may keep the latest message in view). */
  previewShown: () => void;
}

interface OpenViewer {
  el: HTMLElement;
  opener: HTMLElement;
  inert: HTMLElement[];
}

type ThumbFile = WidgetAttachment & { id: string };

export class FileViews {
  /** Every blob: URL made for a thumbnail, revoked by clear(). */
  private readonly urls = new Set<string>();
  /** Fetched bytes, so the viewer and a download do not fetch a shown thumbnail again. */
  private readonly blobs = new Map<string, Blob>();
  private readonly downloading = new Set<string>();
  private viewer: OpenViewer | null = null;
  /** Bumped by clear(): a fetch that finishes after it belongs to a conversation that is gone. */
  private generation = 0;

  constructor(private readonly opts: FileViewOptions) {}

  /** The files of one message, or null when it has none. */
  render(messageId: string, files: readonly Partial<WidgetAttachment>[]): HTMLElement | null {
    if (!Array.isArray(files) || files.length === 0) return null;
    return h(
      this.opts.doc,
      'ul',
      { className: 'files', attrs: { 'aria-label': this.opts.t.files } },
      ...files.map(normaliseFile).map((a) =>
        a.id !== null && a.previewable
          ? this.thumbnail(messageId, { ...a, id: a.id })
          : this.chip(messageId, a),
      ),
    );
  }

  /** Revokes every URL, closes the viewer and forgets fetched bytes (conversation cleared). */
  clear(): void {
    this.generation++;
    this.closeViewer(false);
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.clear();
    this.blobs.clear();
    this.downloading.clear();
  }

  /** Closes the image viewer, if open, without moving focus (the panel is closing). */
  dismissViewer(): void {
    this.closeViewer(false);
  }

  get viewerOpen(): boolean {
    return this.viewer !== null;
  }

  /**
   * Keys while the viewer is open: Escape closes it (not the panel) and Tab stays inside it.
   * Returns true when the key was handled here.
   */
  onKey(e: KeyboardEvent): boolean {
    const v = this.viewer;
    if (!v) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.closeViewer(true);
      return true;
    }
    if (e.key !== 'Tab') return false;
    const focusables = [...v.el.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => !b.disabled,
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) return true;
    const current = (v.el.getRootNode() as ShadowRoot).activeElement;
    const inside = focusables.some((b) => b === current);
    if (!inside || (e.shiftKey && current === first)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (!e.shiftKey && current === last) {
      e.preventDefault();
      first.focus();
    }
    return true;
  }

  // ------------------------------------------------------------------ pieces

  private thumbnail(messageId: string, a: ThumbFile): HTMLElement {
    const { doc, t } = this.opts;
    const img = h(doc, 'img', {
      attrs: { alt: fill(t.previewOf, { name: a.name }), 'data-testid': 'file-thumb-img' },
    });
    const open = h(
      doc,
      'button',
      {
        className: 'thumb',
        attrs: {
          type: 'button',
          'aria-label': fill(t.viewImage, { name: a.name }),
          'data-testid': 'file-thumb',
        },
      },
      img,
    );
    // Nothing to open until the image has decoded.
    open.disabled = true;
    const card = h(
      doc,
      'li',
      { className: 'file-card loading', attrs: { 'data-testid': 'file-card' } },
      open,
      h(
        doc,
        'div',
        { className: 'file-meta' },
        this.nameBlock(a),
        this.downloadButton(messageId, a),
      ),
    );
    const generation = this.generation;
    const fallback = () => {
      card.replaceWith(this.chip(messageId, a));
    };
    img.addEventListener('load', () => {
      open.disabled = false;
      card.className = 'file-card';
      this.opts.previewShown();
    });
    // Not decodable, or the host page's CSP refuses blob: images: the chip still downloads it.
    img.addEventListener('error', fallback);
    open.addEventListener('click', () => {
      const src = img.getAttribute('src');
      if (src) this.openViewer(a, src, open, messageId);
    });
    this.bytes(messageId, a.id, 'inline').then(
      (blob) => {
        if (generation !== this.generation) return;
        img.setAttribute('src', this.objectUrl(blob));
      },
      () => {
        if (generation === this.generation) fallback();
      },
    );
    return card;
  }

  private chip(messageId: string, a: WidgetAttachment): HTMLElement {
    const { doc, t } = this.opts;
    return h(
      doc,
      'li',
      {
        className: a.id === null ? 'file-chip missing' : 'file-chip',
        attrs: { 'data-testid': 'file-chip' },
      },
      h(
        doc,
        'span',
        { className: 'file-glyph' },
        icon(doc, a.contentType.startsWith('image/') ? IMAGE_ICON : DOC_ICON),
      ),
      this.nameBlock(a),
      a.id === null
        ? h(doc, 'span', { className: 'file-note' }, t.fileUnavailable)
        : this.downloadButton(messageId, { ...a, id: a.id }),
    );
  }

  private nameBlock(a: WidgetAttachment): HTMLElement {
    const { doc, t } = this.opts;
    return h(
      doc,
      'span',
      { className: 'file-text' },
      h(doc, 'span', { className: 'file-name', attrs: { title: a.name } }, a.name),
      h(doc, 'span', { className: 'file-size' }, fileLabel(a.contentType, a.size, t)),
    );
  }

  private downloadButton(messageId: string, a: ThumbFile): HTMLButtonElement {
    const { doc, t } = this.opts;
    const label = fill(t.downloadFile, { name: a.name });
    const button = h(
      doc,
      'button',
      {
        className: 'icon-btn file-dl',
        attrs: {
          type: 'button',
          'aria-label': label,
          title: label,
          'data-testid': 'file-download',
        },
      },
      icon(doc, DOWNLOAD_ICON),
    );
    button.addEventListener('click', () => void this.download(messageId, a, button));
    return button;
  }

  // ------------------------------------------------------------------ viewer

  private openViewer(a: ThumbFile, src: string, opener: HTMLElement, messageId: string): void {
    const { doc, t, layer } = this.opts;
    this.closeViewer(false);
    const titleId = uid('viewer-title');
    const close = h(
      doc,
      'button',
      {
        className: 'icon-btn',
        attrs: { type: 'button', 'aria-label': t.closeViewer, 'data-testid': 'viewer-close' },
        on: {
          click: () => {
            this.closeViewer(true);
          },
        },
      },
      icon(doc, CLOSE_ICON),
    );
    const download = h(
      doc,
      'button',
      { className: 'secondary', attrs: { type: 'button', 'data-testid': 'viewer-download' } },
      t.download,
    );
    download.addEventListener('click', () => void this.download(messageId, a, download));
    const el = h(
      doc,
      'div',
      {
        className: 'viewer',
        attrs: {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
          'data-testid': 'file-viewer',
        },
      },
      h(
        doc,
        'div',
        { className: 'viewer-head' },
        h(
          doc,
          'div',
          { className: 'viewer-title' },
          h(doc, 'h3', { attrs: { id: titleId, title: a.name } }, a.name),
          h(doc, 'p', {}, fileLabel(a.contentType, a.size, t)),
        ),
        download,
        close,
      ),
      h(
        doc,
        'div',
        { className: 'viewer-stage' },
        h(doc, 'img', { attrs: { src, alt: a.name, 'data-testid': 'viewer-image' } }),
      ),
    );
    // The rest of the panel is out of reach (keyboard and screen readers) while it is open.
    const inert = [...layer.children].filter(
      (c): c is HTMLElement => c instanceof HTMLElement && !c.hasAttribute('inert'),
    );
    for (const c of inert) c.setAttribute('inert', '');
    layer.appendChild(el);
    this.viewer = { el, opener, inert };
    close.focus();
  }

  private closeViewer(restoreFocus: boolean): void {
    const v = this.viewer;
    if (!v) return;
    this.viewer = null;
    for (const c of v.inert) c.removeAttribute('inert');
    v.el.remove();
    if (restoreFocus && v.opener.isConnected) v.opener.focus();
  }

  // ------------------------------------------------------------------ bytes

  private async bytes(
    messageId: string,
    attachmentId: string,
    disposition: 'inline' | 'attachment',
  ): Promise<Blob> {
    const key = `${messageId}/${attachmentId}`;
    const known = this.blobs.get(key);
    if (known) return known;
    const generation = this.generation;
    const blob = await this.opts.api.attachment(messageId, attachmentId, disposition);
    if (generation === this.generation) this.blobs.set(key, blob);
    return blob;
  }

  private objectUrl(blob: Blob): string {
    const url = URL.createObjectURL(blob);
    this.urls.add(url);
    return url;
  }

  /** Saves the file through a temporary link (the same bytes the server verified). */
  private async download(
    messageId: string,
    a: ThumbFile,
    button: HTMLButtonElement,
  ): Promise<void> {
    const key = `${messageId}/${a.id}`;
    if (this.downloading.has(key)) return;
    this.downloading.add(key);
    button.disabled = true;
    const generation = this.generation;
    try {
      const blob = await this.bytes(messageId, a.id, 'attachment');
      if (generation !== this.generation) return;
      const url = URL.createObjectURL(blob);
      const link = h(this.opts.doc, 'a', {
        attrs: { href: url, download: downloadName(a.name, a.contentType), rel: 'noopener' },
      });
      link.hidden = true;
      this.opts.layer.appendChild(link);
      link.click();
      link.remove();
      // The browser has taken the URL once the click returns; revoke it shortly after.
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 1_000);
    } catch {
      if (generation === this.generation) this.opts.notify(this.opts.t.downloadFailed);
    } finally {
      this.downloading.delete(key);
      button.disabled = false;
    }
  }
}
